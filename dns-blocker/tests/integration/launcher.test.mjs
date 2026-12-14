/**
 * The whole thing, as the user runs it: `demo.js --dev` starts the launcher, which
 * starts the DNS and dashboard processes. Dev mode changes nothing on the laptop.
 * Uses the real block list (skipped if it hasn't been built) and a temporary folder.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from '../../src/config.js';
import { bindPair } from '../../src/dns/server.js';
import { TYPE } from '../../src/dns/wire.js';
import { ask } from '../helpers/dns-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const hasBlocklist = existsSync(path.join(DATA_DIR, 'blocklist.json'));
const dir = mkdtempSync(path.join(tmpdir(), 'dns-blocker-launcher-'));
let launcher;
let output = '';
let dnsPort;
let webPort;

async function freePort() {
  const { udp, tcp } = await bindPair('127.0.0.1', 0);
  const port = tcp.address().port;
  udp.close();
  await new Promise((r) => tcp.close(r));
  return port;
}

const api = (urlPath, init = {}) =>
  fetch(`http://127.0.0.1:${webPort}${urlPath}`, {
    ...init,
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${webPort}`, ...init.headers },
  }).then((r) => r.json());

function waitFor(pattern, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; output so far:\n${output}`)), timeoutMs);
    const check = () => {
      if (pattern.test(output)) {
        clearTimeout(timer);
        launcher.stdout.off('data', check);
        resolve();
      }
    };
    launcher.stdout.on('data', check);
    check();
  });
}

before(async () => {
  if (!hasBlocklist) return;
  dnsPort = await freePort();
  webPort = await freePort();
  launcher = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'bin', 'demo.js'), '--dev', '--no-open'], {
    env: { ...process.env, DNS_BLOCKER_OVERRIDES: JSON.stringify({ dataDir: dir, devPort: dnsPort, dashboardPort: webPort }) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  launcher.stdout.setEncoding('utf8');
  launcher.stderr.setEncoding('utf8');
  launcher.stdout.on('data', (t) => (output += t));
  launcher.stderr.on('data', (t) => (output += t));
  await waitFor(/Press Ctrl\+C to stop/);
});

after(() => {
  if (launcher && launcher.exitCode === null) launcher.kill();
  rmSync(dir, { recursive: true, force: true });
});

test('dev mode starts on its own port and changes nothing on the laptop', { skip: !hasBlocklist && 'run npm run dns:build first' }, () => {
  assert.match(output, /dev mode/);
  assert.match(output, new RegExp(`port ${dnsPort}`));
  assert.doesNotMatch(output, /permission/i);
});

test('the real block list blocks doubleclick.net; local names stay local', { skip: !hasBlocklist }, async () => {
  const a = await ask('doubleclick.net', { port: dnsPort });
  assert.deepEqual(a.answers.map((r) => r.data), ['0.0.0.0']);
  const aaaa = await ask('www.google-analytics.com', { port: dnsPort, type: TYPE.AAAA });
  assert.deepEqual(aaaa.answers.map((r) => r.data), ['::']);
  assert.equal((await ask('printer.local', { port: dnsPort })).rcode, 3);
});

test('the dashboard reaches the DNS process through the launcher', { skip: !hasBlocklist }, async () => {
  const overview = await api('/api/overview');
  assert.equal(overview.mode, 'dev');
  assert.ok(overview.live, 'live status came from the DNS process');
  assert.ok(overview.live.blocklist.domains > 100_000);
  assert.ok(overview.live.queries >= 3);
});

test('a dashboard change reaches the DNS process at once (allow, then remove)', { skip: !hasBlocklist }, async () => {
  await api('/api/rules', { method: 'POST', body: JSON.stringify({ domain: 'doubleclick.net', kind: 'allow' }) });
  // The allowed name now goes to the real internet; we only check it was not blocked.
  const blockedBefore = (await api('/api/overview')).live.blocked;
  await ask('ad.doubleclick.net', { port: dnsPort });
  assert.equal((await api('/api/overview')).live.blocked, blockedBefore, 'allowed now, so not counted as blocked');

  await fetch(`http://127.0.0.1:${webPort}/api/rules/doubleclick.net`, { method: 'DELETE', headers: { origin: `http://127.0.0.1:${webPort}` } });
  const again = await ask('x.doubleclick.net', { port: dnsPort });
  assert.deepEqual(again.answers.map((r) => r.data), ['0.0.0.0']);
});

test('this laptop shows up as a device, logged and counted', { skip: !hasBlocklist }, async () => {
  await new Promise((r) => setTimeout(r, 6000)); // counts reach the database every 5 s
  const devices = await api('/api/devices');
  const laptop = devices.find((d) => d.isThisLaptop);
  assert.ok(laptop, JSON.stringify(devices));
  assert.ok(laptop.today.queries >= 5);
  assert.ok(laptop.today.blocked >= 3);
  const logRows = await api(`/api/devices/${laptop.id}/log?filter=blocked`);
  assert.ok(logRows.some((r) => r.name === 'doubleclick.net'));
});

test('Stop on the dashboard shuts everything down cleanly', { skip: !hasBlocklist }, async () => {
  const exited = new Promise((resolve) => launcher.once('exit', resolve));
  await api('/api/stop', { method: 'POST', body: JSON.stringify({ clearLogs: false }) });
  const code = await exited;
  assert.equal(code, 0, output);
  assert.match(output, /Stopped\./);
  assert.ok(existsSync(path.join(dir, 'cache.json')), 'cache saved for the next start');
  await assert.rejects(ask('doubleclick.net', { port: dnsPort, timeoutMs: 500 }), 'nothing answers any more');
});
