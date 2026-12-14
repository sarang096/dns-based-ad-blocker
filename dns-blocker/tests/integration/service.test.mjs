/**
 * The whole DNS process, end to end, against a fake upstream:
 *   127.0.0.1 = a device using the blocker, 127.0.0.2 = one that is paused,
 *   127.0.0.3 = a device the blocker has never seen.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULTS, withPaths } from '../../src/config.js';
import { openDatabase } from '../../src/db/database.js';
import { createDnsService } from '../../src/dns/service.js';
import { Upstreams } from '../../src/dns/upstream.js';
import { TYPE } from '../../src/dns/wire.js';
import { isPrivateAddress } from '../../src/shared/network.js';
import { ask, buildQuery, sendTcp, sendUdp } from '../helpers/dns-client.mjs';
import { startFakeUpstream } from '../helpers/fake-upstream.mjs';

const DEVICE = '127.0.0.1';
const PAUSED = '127.0.0.2';
const NEW_DEVICE = '127.0.0.3';

const dir = mkdtempSync(path.join(tmpdir(), 'dns-blocker-test-'));
const errors = [];
let upstream;
let service;
let port;
let db;
let config;

const askFrom = (from, name, options = {}) => ask(name, { port, from, ...options });

async function setDevice(ip, { pausedUntil = 0 } = {}) {
  db.prepare(
    `INSERT INTO devices (ip, paused_until, first_seen, last_seen) VALUES (?, ?, 0, 0)
     ON CONFLICT(ip) DO UPDATE SET paused_until = excluded.paused_until`,
  ).run(ip, pausedUntil);
  await service.reload();
}

async function setRules(rules) {
  db.exec('DELETE FROM domain_rules');
  for (const [domain, kind] of rules) db.prepare('INSERT INTO domain_rules VALUES (?, ?, 0)').run(domain, kind);
  await service.reload();
}

before(async () => {
  writeFileSync(
    path.join(dir, 'blocklist.json'),
    JSON.stringify({ builtAt: 'test', sources: [], blocked: ['adnet.test', 'tracker.test'], exceptions: ['ok.adnet.test'] }),
  );
  upstream = await startFakeUpstream();
  config = withPaths({
    ...DEFAULTS,
    dataDir: dir,
    blocklistFile: path.join(dir, 'blocklist.json'),
    listen: ['127.0.0.1'],
    port: 0,
    upstreams: [upstream.server],
  });
  service = await createDnsService(config, { onError: (e) => errors.push(e) });
  port = service.bound[0].port;
  db = openDatabase(config.dbFile);
  await setDevice(PAUSED, { pausedUntil: Date.now() + 3_600_000 });
});

after(async () => {
  db?.close();
  upstream?.close();
  rmSync(dir, { recursive: true, force: true });
});

test('a device gets 0.0.0.0 for an ad domain, answered without asking the internet', async () => {
  const a = await askFrom(DEVICE, 'banner.adnet.test');
  assert.equal(a.rcode, 0);
  assert.deepEqual(a.answers.map((r) => r.data), ['0.0.0.0']);
  assert.equal(a.answers[0].ttl, 10);

  const aaaa = await askFrom(DEVICE, 'banner.adnet.test', { type: TYPE.AAAA });
  assert.deepEqual(aaaa.answers.map((r) => r.data), ['::']);

  const https = await askFrom(DEVICE, 'banner.adnet.test', { type: TYPE.HTTPS });
  assert.equal(https.rcode, 0);
  assert.equal(https.answers.length, 0, 'other types get an empty answer');

  assert.equal(upstream.count('banner.adnet.test'), 0);
});

test('an exception from the lists is not blocked', async () => {
  const a = await askFrom(DEVICE, 'ok.adnet.test');
  assert.deepEqual(a.answers.map((r) => r.data), ['192.0.2.1']);
});

test('a paused device gets the real answer for the same ad domain', async () => {
  const a = await askFrom(PAUSED, 'banner.adnet.test');
  assert.deepEqual(a.answers.map((r) => r.data), ['192.0.2.1']);
});

test('the second identical question is answered from memory, with the TTL counting down', async () => {
  const first = await askFrom(PAUSED, 'news.site.test');
  assert.equal(first.answers[0].ttl, 300);
  await sleep(1100);
  const second = await askFrom(DEVICE, 'news.site.test');
  assert.deepEqual(second.answers.map((r) => r.data), ['192.0.2.1']);
  assert.ok(second.answers[0].ttl <= 299, `ttl ${second.answers[0].ttl}`);
  assert.equal(upstream.count('news.site.test'), 1);
});

test('20 devices asking the same new name at once cause one upstream question', async () => {
  upstream.set('slow.site.test', { delay: 200 });
  const replies = await Promise.all(Array.from({ length: 20 }, (_, i) => askFrom(i % 2 ? DEVICE : PAUSED, 'slow.site.test')));
  assert.ok(replies.every((r) => r.answers[0]?.data === '192.0.2.1'));
  assert.equal(upstream.count('slow.site.test'), 1);
});

test('the faster of two upstreams answers, and is ranked first afterwards', async () => {
  const opened = [];
  try {
    const slow = await startFakeUpstream({ delay: 400 });
    opened.push(slow);
    const fast = await startFakeUpstream();
    opened.push(fast);
    const upstreams = new Upstreams({ servers: [slow.server, fast.server] });
    opened.push(upstreams);
    await upstreams.start();
    const result = await upstreams.query({ name: 'race.test', type: TYPE.A, cls: 1 });
    assert.equal(result.server, '127.0.0.1');
    assert.ok(result.ms < 300, `took ${result.ms} ms`);
    await sleep(450); // let the slow one answer too
    assert.equal(upstreams.ranked()[0].port, fast.port);
  } finally {
    for (const thing of opened) thing.close();
  }
});

test('an expired answer is served at once while a fresh one is fetched (serve-stale)', async () => {
  upstream.set('short.site.test', { ttl: 1 });
  await askFrom(DEVICE, 'short.site.test');
  await sleep(1200);
  upstream.set('short.site.test', { silent: true }); // the internet "goes down"
  const staleBefore = service.status().actions.stale;
  const stale = await askFrom(DEVICE, 'short.site.test');
  assert.deepEqual(stale.answers.map((r) => r.data), ['192.0.2.1']);
  assert.equal(stale.answers[0].ttl, 1, 'stale TTL is 30 s, but never more than the record\'s own TTL');
  assert.ok(stale.ms < 100, `took ${stale.ms} ms`);
  assert.equal(service.status().actions.stale, staleBefore + 1);
});

test('an upstream that never answers gives SERVFAIL within 2 seconds', async () => {
  upstream.set('silent.site.test', { silent: true });
  const a = await askFrom(DEVICE, 'silent.site.test');
  assert.equal(a.rcode, 2);
  assert.ok(a.ms < 2200, `took ${a.ms} ms`);
});

test('SERVFAIL from upstream is passed on but never cached', async () => {
  upstream.set('broken.site.test', { rcode: 2 });
  assert.equal((await askFrom(DEVICE, 'broken.site.test')).rcode, 2);
  assert.equal((await askFrom(DEVICE, 'broken.site.test')).rcode, 2);
  assert.equal(upstream.count('broken.site.test'), 2);
});

test('NXDOMAIN is cached (negative caching)', async () => {
  upstream.set('nope.site.test', { rcode: 3 });
  assert.equal((await askFrom(DEVICE, 'nope.site.test')).rcode, 3);
  assert.equal((await askFrom(DEVICE, 'nope.site.test')).rcode, 3);
  assert.equal(upstream.count('nope.site.test'), 1);
});

test('a name that is an alias (CNAME) of a tracker is blocked too (unless the device is paused)', async () => {
  upstream.set('metrics.news.test', { cname: 'x.tracker.test' });
  const blocked = await askFrom(DEVICE, 'metrics.news.test');
  assert.deepEqual(blocked.answers.map((r) => r.data), ['0.0.0.0']);
  const real = await askFrom(PAUSED, 'metrics.news.test');
  assert.deepEqual(real.answers.map((r) => r.data), ['x.tracker.test', '198.51.100.7']);
});

test('browser "secure DNS" canaries say NXDOMAIN (unless the device is paused)', async () => {
  assert.equal((await askFrom(DEVICE, 'use-application-dns.net')).rcode, 3);
  assert.equal((await askFrom(PAUSED, 'use-application-dns.net')).rcode, 0);
});

test('local names never leave the house', async () => {
  const printer = await askFrom(PAUSED, 'printer.local');
  assert.equal(printer.rcode, 3);
  assert.ok(printer.aa);
  const reverse = await askFrom(PAUSED, '7.1.168.192.in-addr.arpa', { type: TYPE.PTR });
  assert.equal(reverse.rcode, 3);
  assert.equal(upstream.count('printer.local') + upstream.count('7.1.168.192.in-addr.arpa'), 0);
});

test('big answers: TC over small UDP, everything over TCP or with EDNS', async () => {
  upstream.set('big.site.test', { count: 60 });
  const small = await askFrom(DEVICE, 'big.site.test', { edns: false });
  assert.ok(small.tc, 'should be marked truncated');
  assert.ok(small.size <= 512);
  const overTcp = await askFrom(DEVICE, 'big.site.test', { edns: false, tcp: true });
  assert.equal(overTcp.answers.length, 60);
  assert.ok(!overTcp.tc);
  const withEdns = await askFrom(DEVICE, 'big.site.test');
  assert.equal(withEdns.answers.length, 60);
  assert.ok(withEdns.hasOpt);
});

test('when the upstream says "truncated", the blocker asks it again over TCP', async () => {
  upstream.set('huge.site.test', { count: 10, truncateUdp: true });
  const a = await askFrom(DEVICE, 'huge.site.test');
  assert.equal(a.answers.length, 10);
  assert.equal(upstream.count('huge.site.test', 'tcp'), 1);
});

test('pausing a device lets ads through until the pause ends', async () => {
  await setDevice(DEVICE, { pausedUntil: Date.now() + 60_000 });
  assert.deepEqual((await askFrom(DEVICE, 'paused.adnet.test')).answers.map((r) => r.data), ['192.0.2.1']);
  await setDevice(DEVICE, { pausedUntil: 0 });
  assert.deepEqual((await askFrom(DEVICE, 'paused2.adnet.test')).answers.map((r) => r.data), ['0.0.0.0']);
});

test('the user\'s own allow and block rules win', async () => {
  await setRules([
    ['shop.adnet.test', 'allow'],
    ['annoying.site.test', 'block'],
  ]);
  assert.deepEqual((await askFrom(DEVICE, 'shop.adnet.test')).answers.map((r) => r.data), ['192.0.2.1']);
  assert.deepEqual((await askFrom(DEVICE, 'cdn.annoying.site.test')).answers.map((r) => r.data), ['0.0.0.0']);
  assert.deepEqual((await askFrom(PAUSED, 'annoying.site.test')).answers.map((r) => r.data), ['192.0.2.1']);
  await setRules([]);
});

test('connectivity checks are never blocked, even if a list or the user blocks them', async () => {
  await setRules([['msftconnecttest.com', 'block']]);
  const a = await askFrom(DEVICE, 'www.msftconnecttest.com');
  assert.deepEqual(a.answers.map((r) => r.data), ['192.0.2.1']);
  await setRules([]);
});

test('a device the blocker has never seen is blocked from its very first question', async () => {
  const a = await askFrom(NEW_DEVICE, 'first.adnet.test');
  assert.deepEqual(a.answers.map((r) => r.data), ['0.0.0.0']);
});

test('every question is logged and counted, per device', async () => {
  service.flush();
  await sleep(300);
  const logged = db
    .prepare('SELECT DISTINCT d.ip FROM query_log q JOIN devices d ON d.id = q.device_id ORDER BY d.ip')
    .all()
    .map((r) => r.ip);
  assert.deepEqual(logged, [DEVICE, PAUSED, NEW_DEVICE]);

  const counted = db
    .prepare('SELECT d.ip, sum(s.queries) AS queries FROM hourly_stats s JOIN devices d ON d.id = s.device_id GROUP BY d.ip ORDER BY d.ip')
    .all();
  assert.deepEqual(counted.map((r) => r.ip), [DEVICE, PAUSED, NEW_DEVICE]);
  assert.ok(counted.every((r) => r.queries > 0));

  const named = db.prepare('SELECT name FROM devices WHERE ip = ?').get(DEVICE);
  assert.equal(named.name, 'This laptop');
});

test('blocked and cached answers take well under a millisecond inside the server', async () => {
  for (let i = 0; i < 200; i++) await askFrom(DEVICE, `n${i}.adnet.test`);
  const { fast } = service.status();
  assert.ok(fast.samples >= 200);
  assert.ok(fast.p95Ms < 2, `p95 ${fast.p95Ms} ms`);
});

test('random and mangled packets never crash the server', async () => {
  const valid = buildQuery('fuzz.site.test', TYPE.A);
  const packets = [];
  for (let i = 0; i < 1500; i++) {
    const random = Buffer.alloc(Math.floor(Math.random() * 300));
    for (let j = 0; j < random.length; j++) random[j] = Math.floor(Math.random() * 256);
    packets.push(random);
    const mangled = Buffer.from(valid);
    for (let k = 0; k < 1 + Math.floor(Math.random() * 4); k++) mangled[Math.floor(Math.random() * mangled.length)] = Math.floor(Math.random() * 256);
    packets.push(mangled.subarray(0, Math.floor(Math.random() * (mangled.length + 1))));
    packets.push(mangled);
  }
  // A name that points to itself (compression loop).
  const loop = Buffer.from(valid.subarray(0, 12));
  loop.writeUInt16BE(0, 10);
  packets.push(Buffer.concat([loop, Buffer.from([0xc0, 0x0c, 0, 1, 0, 1])]));

  for (let i = 0; i < packets.length; i += 250) {
    await Promise.all(packets.slice(i, i + 250).map((p) => sendUdp(p, { port, timeoutMs: 300 }).catch(() => null)));
  }
  await Promise.all(packets.slice(0, 50).map((p) => sendTcp(p, { port, timeoutMs: 300 }).catch(() => null)));

  const after = await askFrom(DEVICE, 'still-alive.site.test');
  assert.deepEqual(after.answers.map((r) => r.data), ['192.0.2.1']);
  assert.ok(service.status().malformed > 0);
  assert.deepEqual(errors.map((e) => e.message), []);
});

test('a name that cannot be sent on is a SERVFAIL, and is not blamed on the upstream', async () => {
  const failuresBefore = service.status().upstreams[0].failures;
  // One label that is just "." - legal on the wire, but it can't be written as a name.
  const header = Buffer.from([0, 7, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  const query = Buffer.concat([header, Buffer.from([1, 0x2e, 0, 0, 1, 0, 1])]);
  const reply = await sendUdp(query, { port });
  assert.equal(reply.buf.readUInt16BE(2) & 0x0f, 2);
  assert.equal(service.status().upstreams[0].failures, failuresBefore);
});

test('only addresses from the home network are answered', () => {
  for (const ip of ['192.168.1.20', '10.0.0.5', '172.16.3.4', '127.0.0.1', '::1', 'fe80::1%12', '::ffff:192.168.1.9', 'fd00::5']) {
    assert.ok(isPrivateAddress(ip), ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:1.1.1.1']) {
    assert.ok(!isPrivateAddress(ip), ip);
  }
});

test('stopping saves the cache, and the next start answers from it without asking the internet', async () => {
  await service.stop();
  assert.ok(existsSync(config.cacheFile));

  db.prepare("INSERT INTO devices (ip, first_seen, last_seen) VALUES ('192.168.1.99', 0, ?)").run(Date.now() - 31 * 86_400_000);
  service = await createDnsService(config, { onError: (e) => errors.push(e) });
  port = service.bound[0].port;
  assert.ok(service.status().cache.loadedFromDisk > 0);
  await sleep(200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM devices WHERE ip = '192.168.1.99'").get().n, 0, 'devices not seen for 30 days are removed');
  const before = upstream.count('news.site.test');
  const a = await askFrom(DEVICE, 'news.site.test');
  assert.deepEqual(a.answers.map((r) => r.data), ['192.0.2.1']);
  assert.equal(upstream.count('news.site.test'), before);
  await service.stop();
});
