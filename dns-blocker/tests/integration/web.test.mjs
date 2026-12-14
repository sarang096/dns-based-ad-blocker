/**
 * The dashboard API, with a temporary database and a pretend DNS process.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hourStart, openDatabase } from '../../src/db/database.js';
import { bindPair } from '../../src/dns/server.js';
import { cleanDomain, createApp } from '../../src/web/app.js';

const dir = mkdtempSync(path.join(tmpdir(), 'dns-blocker-web-'));
const calls = [];
const rpc = {
  async call(to, type) {
    calls.push(`${to}:${type}`);
    if (type === 'status') return { cacheHitRate: 0.5, upstreams: [], blocklist: null };
    return { ok: true };
  },
};
let db;
let server;
let port;

/** A request with full control over the Host and Origin headers (fetch can't set Host). */
function request(method, urlPath, { body, host = `127.0.0.1:${port}`, origin, type = 'application/json' } = {}) {
  const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, headers: { host, ...(origin && { origin }), ...(data && { 'content-type': type, 'content-length': Buffer.byteLength(data) }) } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, json, text, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

before(async () => {
  db = openDatabase(path.join(dir, 'blocker.db'));
  const now = Date.now();
  db.prepare("INSERT INTO devices (ip, name, first_seen, last_seen) VALUES ('127.0.0.1', 'This laptop', ?, ?)").run(now, now);
  db.prepare("INSERT INTO devices (ip, hostname, mac, first_seen, last_seen) VALUES ('192.168.1.20', 'Galaxy-S23', '2a:11:22:33:44:55', ?, ?)").run(now, now);
  db.prepare('INSERT INTO hourly_stats VALUES (?, 1, 100, 25), (?, 2, 50, 5)').run(hourStart(now), hourStart(now));
  const log = db.prepare('INSERT INTO query_log (ts, device_id, name, type, action, ms) VALUES (?, ?, ?, ?, ?, ?)');
  log.run(now, 2, 'doubleclick.net', 'A', 'blocked', 0.1);
  log.run(now, 2, 'doubleclick.net', 'A', 'blocked', 0.1);
  log.run(now, 2, '<img src=x onerror=alert(1)>.evil', 'A', 'blocked', 0.1);
  log.run(now, 2, 'wikipedia.org', 'A', 'forwarded', 9.5);

  const free = await bindPair('127.0.0.1', 0); // a port that is free right now
  port = free.tcp.address().port;
  free.udp.close();
  await new Promise((r) => free.tcp.close(r));

  const app = createApp({ db, rpc, config: { dashboardPort: port, mode: 'demo', lanAddress: '192.168.1.7', port: 53 } });
  server = app.listen(port, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
});

after(() => {
  server?.close();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

test('requests addressed to another host name are refused (DNS rebinding)', async () => {
  assert.equal((await request('GET', '/api/overview', { host: 'evil.example:80' })).status, 403);
  assert.equal((await request('GET', '/api/overview')).status, 200);
  assert.equal((await request('GET', '/api/overview', { host: `localhost:${port}` })).status, 200);
});

test('changes from another site, or not sent as JSON, are refused', async () => {
  const fromEvil = await request('POST', '/api/rules', { body: { domain: 'x.com', kind: 'allow' }, origin: 'http://evil.example' });
  assert.equal(fromEvil.status, 403);
  const form = await request('POST', '/api/rules', { body: 'domain=x.com&kind=allow', type: 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${port}` });
  assert.equal(form.status, 415);
});

test('pages carry a strict Content-Security-Policy', async () => {
  const page = await request('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.match(page.text, /DNS blocker/);
});

test('overview: today\'s totals, 24 hours, most blocked domains and live status', async () => {
  const { json } = await request('GET', '/api/overview');
  assert.deepEqual(json.today, { queries: 150, blocked: 30 });
  assert.equal(json.hourly.length, 24);
  assert.equal(json.hourly.at(-1).queries, 150);
  assert.equal(json.topBlocked[0].name, 'doubleclick.net');
  assert.equal(json.topBlocked[0].count, 2);
  assert.equal(json.live.cacheHitRate, 0.5);
  assert.equal(json.address, '192.168.1.7');
});

test('devices: list with today\'s counts; rename, pause and resume', async () => {
  const { json: devices } = await request('GET', '/api/devices');
  const phone = devices.find((d) => d.ip === '192.168.1.20');
  assert.equal(phone.today.queries, 50);
  assert.equal(phone.randomMac, true);
  assert.equal(devices.find((d) => d.ip === '127.0.0.1').isThisLaptop, true);

  calls.length = 0;
  const renamed = await request('PATCH', `/api/devices/${phone.id}`, { body: { name: "Riya's phone" } });
  assert.equal(renamed.json.name, "Riya's phone");
  assert.deepEqual(calls, [], 'renaming does not need the DNS process');

  const paused = await request('PATCH', `/api/devices/${phone.id}`, { body: { pauseMinutes: 10 } });
  assert.ok(paused.json.pausedUntil > Date.now() + 9 * 60_000);
  assert.deepEqual(calls, ['dns:reload']);
  const resumed = await request('PATCH', `/api/devices/${phone.id}`, { body: { pauseMinutes: 0 } });
  assert.equal(resumed.json.pausedUntil, 0);

  assert.equal((await request('PATCH', `/api/devices/${phone.id}`, { body: { pauseMinutes: -5 } })).status, 400);
  assert.equal((await request('PATCH', '/api/devices/9999', { body: { name: 'x' } })).status, 404);
});

test('device log: all questions or only the blocked ones, names returned as plain data', async () => {
  const { json: all } = await request('GET', '/api/devices/2/log');
  assert.equal(all.length, 4);
  const { json: blocked } = await request('GET', '/api/devices/2/log?filter=blocked');
  assert.equal(blocked.length, 3);
  assert.ok(blocked.some((r) => r.name.startsWith('<img')), 'stored as sent; the page shows it as text');
});

test('rules: messy input is cleaned up, bad input refused, rules can be removed', async () => {
  calls.length = 0;
  const added = await request('POST', '/api/rules', { body: { domain: ' https://Ads.Example.com/path?q=1 ', kind: 'block' } });
  assert.deepEqual(added.json, { domain: 'ads.example.com', kind: 'block' });
  assert.deepEqual(calls, ['dns:reload']);
  assert.equal((await request('POST', '/api/rules', { body: { domain: 'not a domain', kind: 'block' } })).status, 400);
  assert.equal((await request('POST', '/api/rules', { body: { domain: 'x.com', kind: 'maybe' } })).status, 400);

  const { json: rules } = await request('GET', '/api/rules');
  assert.deepEqual(rules.map((r) => [r.domain, r.kind]), [['ads.example.com', 'block']]);
  await request('DELETE', '/api/rules/ads.example.com');
  assert.deepEqual((await request('GET', '/api/rules')).json, []);
});

test('devices seen recently (other than this laptop) are listed before stopping', async () => {
  const { json } = await request('GET', '/api/still-pointing');
  assert.deepEqual(json.map((d) => d.ip), ['192.168.1.20']);
});

test('clearing the logs keeps the hourly totals; forgetting a device removes it', async () => {
  const { json } = await request('POST', '/api/logs/clear');
  assert.equal(json.deleted, 4);
  assert.equal((await request('GET', '/api/overview')).json.today.queries, 150);
  assert.equal((await request('DELETE', '/api/devices/2')).status, 200);
  assert.deepEqual((await request('GET', '/api/devices')).json.map((d) => d.ip), ['127.0.0.1']);
});

test('the stop button asks the launcher to stop', async () => {
  calls.length = 0;
  await request('POST', '/api/stop', { body: { clearLogs: true }, origin: `http://127.0.0.1:${port}` });
  assert.deepEqual(calls, ['launcher:stop']);
});

test('cleanDomain accepts the ways people type a domain', () => {
  assert.equal(cleanDomain('Ads.Example.COM.'), 'ads.example.com');
  assert.equal(cleanDomain('||tracker.net^'), 'tracker.net');
  assert.equal(cleanDomain('*.cdn.example.org'), 'cdn.example.org');
  assert.equal(cleanDomain('http://müller.de/x'), 'xn--mller-kva.de');
  assert.equal(cleanDomain('localhost'), null);
  assert.equal(cleanDomain('a b.com'), null);
  assert.equal(cleanDomain(42), null);
});
