/**
 * A pretend upstream DNS server (like 1.1.1.1) for the tests, so they never touch the
 * real internet. How it answers each name can be set:
 *
 *   upstream.set('slow.test', { delay: 300 })
 *   upstream.set('alias.test', { cname: 'x.tracker.test' })
 *   upstream.set('gone.test', { silent: true })
 *   upstream.set('big.test', { count: 60 })              // 60 A records
 *   upstream.set('huge.test', { count: 100, truncateUdp: true })
 *   upstream.set('bad.test', { rcode: 2 })               // SERVFAIL
 *
 * Every other name gets one A record (192.0.2.1, TTL 300).
 */
import { bindPair } from '../../src/dns/server.js';
import { parseQuery, TYPE } from '../../src/dns/wire.js';
import { encodeName } from './dns-client.mjs';

export async function startFakeUpstream({ address = '127.0.0.1', delay = 0 } = {}) {
  const behaviours = new Map();
  const counts = { udp: new Map(), tcp: new Map() };

  function answer(msg, transport) {
    const query = parseQuery(msg);
    const { name, type } = query.question;
    counts[transport].set(name, (counts[transport].get(name) ?? 0) + 1);
    const b = { ttl: 300, count: 1, delay, ...behaviours.get(name) };
    if (b.silent) return { delay: 0, reply: null };

    const header = Buffer.alloc(12);
    header.writeUInt16BE(query.id, 0);
    let flags = 0x8180 | (b.rcode ?? 0); // QR, RD, RA
    const records = [];
    if (transport === 'udp' && b.truncateUdp) {
      flags |= 0x0200; // TC: "too big, ask over TCP"
    } else if (!b.rcode) {
      if (b.cname) {
        records.push(record(Buffer.from([0xc0, 0x0c]), TYPE.CNAME, b.ttl, encodeName(b.cname)));
        if (type === TYPE.A) records.push(record(encodeName(b.cname), TYPE.A, b.ttl, Buffer.from([198, 51, 100, 7])));
      } else if (type === TYPE.A) {
        for (let i = 0; i < b.count; i++) records.push(record(Buffer.from([0xc0, 0x0c]), TYPE.A, b.ttl, Buffer.from([192, 0, 2, (i % 254) + 1])));
      }
    }
    header.writeUInt16BE(flags, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(records.length, 6);
    header.writeUInt16BE(query.edns ? 1 : 0, 10);
    const opt = Buffer.alloc(11);
    opt.writeUInt16BE(TYPE.OPT, 1);
    opt.writeUInt16BE(1232, 3);
    const reply = Buffer.concat([header, query.questionBytes, ...records, ...(query.edns ? [opt] : [])]);
    return { delay: b.delay, reply };
  }

  const { udp, tcp } = await bindPair(address, 0);
  udp.on('message', (msg, rinfo) => {
    const { delay: wait, reply } = answer(msg, 'udp');
    if (reply) setTimeout(() => udp.send(reply, rinfo.port, rinfo.address), wait);
  });
  const port = udp.address().port;

  tcp.on('connection', (socket) => {
    socket.on('error', () => {});
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2 && pending.length >= 2 + pending.readUInt16BE(0)) {
        const msg = pending.subarray(2, 2 + pending.readUInt16BE(0));
        pending = pending.subarray(2 + msg.length);
        const { delay: wait, reply } = answer(msg, 'tcp');
        if (!reply) continue;
        const frame = Buffer.alloc(2 + reply.length);
        frame.writeUInt16BE(reply.length, 0);
        reply.copy(frame, 2);
        setTimeout(() => socket.destroyed || socket.write(frame), wait);
      }
    });
  });

  return {
    address,
    port,
    server: `${address}:${port}`,
    set: (name, behaviour) => behaviours.set(name, behaviour),
    clear: (name) => behaviours.delete(name),
    count: (name, transport = 'udp') => counts[transport].get(name) ?? 0,
    close() {
      udp.close();
      tcp.close();
    },
  };
}

function record(owner, type, ttl, data) {
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(type, 0);
  fixed.writeUInt16BE(1, 2);
  fixed.writeUInt32BE(ttl, 4);
  fixed.writeUInt16BE(data.length, 8);
  return Buffer.concat([owner, fixed, data]);
}
