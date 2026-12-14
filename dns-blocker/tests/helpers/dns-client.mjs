/**
 * A small DNS client for the tests. It can send from any local address, so
 * 127.0.0.1 and 127.0.0.2 look like two different devices to the blocker.
 */
import dgram from 'node:dgram';
import net from 'node:net';
import { readName, TYPE } from '../../src/dns/wire.js';

let nextId = 1;

export function encodeName(name) {
  const parts = name.split('.').filter(Boolean).flatMap((label) => [Buffer.from([label.length]), Buffer.from(label, 'latin1')]);
  return Buffer.concat([...parts, Buffer.from([0])]);
}

export function buildQuery(name, type = TYPE.A, { id = nextId++ & 0xffff, edns = true, udpSize = 1232, flags = 0x0100 } = {}) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(flags, 2); // RD
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(edns ? 1 : 0, 10);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(1, 2);
  const parts = [header, encodeName(name), tail];
  if (edns) {
    const opt = Buffer.alloc(11);
    opt.writeUInt16BE(TYPE.OPT, 1);
    opt.writeUInt16BE(udpSize, 3);
    parts.push(opt);
  }
  return Buffer.concat(parts);
}

export function parseReply(buf) {
  const flags = buf.readUInt16BE(2);
  const counts = [4, 6, 8, 10].map((o) => buf.readUInt16BE(o));
  let offset = 12;
  let question = null;
  if (counts[0]) {
    const { name, end } = readName(buf, offset);
    question = { name, type: buf.readUInt16BE(end) };
    offset = end + 4;
  }
  const records = [];
  for (let i = 0; i < counts[1] + counts[2] + counts[3]; i++) {
    const { name, end } = readName(buf, offset);
    const type = buf.readUInt16BE(end);
    const ttl = buf.readUInt32BE(end + 4);
    const length = buf.readUInt16BE(end + 8);
    const rdata = buf.subarray(end + 10, end + 10 + length);
    let data = rdata;
    if (type === TYPE.A) data = [...rdata].join('.');
    else if (type === TYPE.AAAA) data = ipv6(rdata);
    else if (type === TYPE.CNAME) data = readName(buf, end + 10).name;
    records.push({ section: i < counts[1] ? 'answer' : i < counts[1] + counts[2] ? 'authority' : 'additional', name, type, ttl, data });
    offset = end + 10 + length;
  }
  return {
    id: buf.readUInt16BE(0),
    rcode: flags & 0x0f,
    aa: Boolean(flags & 0x0400),
    tc: Boolean(flags & 0x0200),
    rd: Boolean(flags & 0x0100),
    question,
    answers: records.filter((r) => r.section === 'answer'),
    hasOpt: records.some((r) => r.type === TYPE.OPT),
    size: buf.length,
  };
}

function ipv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  return groups.join(':').replace(/(^|:)0(:0)+(:|$)/, '::');
}

/** Sends a query and waits for the reply. Rejects after timeoutMs with no reply. */
export function sendUdp(query, { port, server = '127.0.0.1', from = '127.0.0.1', timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const started = performance.now();
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('no reply'));
    }, timeoutMs);
    socket.on('message', (msg) => {
      clearTimeout(timer);
      socket.close();
      resolve({ buf: msg, ms: performance.now() - started });
    });
    socket.bind({ address: from, port: 0 }, () => socket.send(query, port, server));
  });
}

export function sendTcp(query, { port, server = '127.0.0.1', from = '127.0.0.1', timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const socket = net.connect({ host: server, port, localAddress: from });
    let pending = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('no reply'));
    }, timeoutMs);
    socket.on('connect', () => {
      const frame = Buffer.alloc(2 + query.length);
      frame.writeUInt16BE(query.length, 0);
      query.copy(frame, 2);
      socket.write(frame);
    });
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length >= 2 && pending.length >= 2 + pending.readUInt16BE(0)) {
        clearTimeout(timer);
        socket.destroy();
        resolve({ buf: pending.subarray(2, 2 + pending.readUInt16BE(0)), ms: performance.now() - started });
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** ask('ads.example', { port, from: '127.0.0.2', type: TYPE.AAAA, tcp: true }) */
export async function ask(name, { type = TYPE.A, edns = true, udpSize, tcp = false, ...where }) {
  const query = buildQuery(name, type, { edns, udpSize });
  const { buf, ms } = await (tcp ? sendTcp : sendUdp)(query, where);
  return { ...parseReply(buf), ms };
}
