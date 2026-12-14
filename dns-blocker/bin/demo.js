/**
 * Starts the DNS blocker for a demo, and puts everything back when it stops.
 *
 *   npm run dns:demo    the real thing: port 53, this laptop's DNS points at the blocker,
 *                       phones on the Wi-Fi can use it (Windows asks for permission)
 *   npm run dns:dev     safe mode: port 5300, nothing on the laptop is changed
 *
 * Options: --no-open (don't open the dashboard), --clear-logs-on-stop
 *
 * Order matters:
 *   start: block list check -> DNS process -> dashboard -> (demo) laptop settings
 *   stop:  (demo) laptop settings back -> DNS + dashboard stop
 * The laptop's DNS is changed only once the blocker answers, and put back before it
 * stops, so the laptop is never left without DNS. The old settings are saved to a file
 * first; if the demo is killed, "npm run dns:restore" puts them back.
 */
import { fork } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/database.js';
import { SELF_ADDRESS } from '../src/dns/devices.js';
import { applyDemo, CancelledError, detectNetwork, keepAwake, openBrowser, restore } from '../src/launcher/windows.js';

const args = new Set(process.argv.slice(2));
const DEV = args.has('--dev');
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const log = (...parts) => console.log(...parts);
const ok = (text) => log(`  ✓ ${text}`);
const warn = (text) => log(`  ! ${text}`);

const base = loadConfig();
const resultFile = path.join(base.dataDir, 'elevated-result.txt');

const children = {}; // name -> { process, ready }
const pending = new Map(); // request id -> { resolve, reject, timer }
let nextId = 1;
let state = null; // saved laptop settings while they are changed
let systemChanged = false;
let stopping = false;
let restoreFailures = 0;
let awake = null;

// ---- messages between the processes ---------------------------------------------------

function route(message, from) {
  if (!message || typeof message !== 'object') return;
  if (message.to === 'launcher') {
    if (message.replyTo) {
      const waiting = pending.get(message.replyTo);
      if (!waiting) return;
      pending.delete(message.replyTo);
      clearTimeout(waiting.timer);
      if (message.error) waiting.reject(new Error(message.error));
      else waiting.resolve(message.result);
    } else if (message.type === 'stop') {
      children[from]?.process.send({ to: from, from: 'launcher', replyTo: message.id, result: { ok: true } });
      stop({ clearLogs: Boolean(message.payload?.clearLogs) });
    } else if (message.type === 'ready' || message.type === 'failed') {
      children[from]?.onStatus?.(message.type, message.payload);
    }
    return;
  }
  const target = children[message.to];
  if (target?.process.connected) target.process.send(message);
  else if (message.id) children[from]?.process.send({ to: from, from: 'launcher', replyTo: message.id, error: `${message.to} is not running` });
}

function call(name, type, payload, timeoutMs = 5000) {
  const child = children[name];
  if (!child?.process.connected) return Promise.reject(new Error(`${name} is not running`));
  const id = `launcher-${nextId++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${name} did not answer`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.process.send({ to: name, from: 'launcher', id, type, payload });
  });
}

// ---- child processes -----------------------------------------------------------------

const restarts = { dns: [], web: [] };

function startChild(name, file, config) {
  return new Promise((resolve, reject) => {
    const proc = fork(path.join(SRC, file), [], {
      env: { ...process.env, DNS_BLOCKER_CONFIG: JSON.stringify(config) },
      execArgv: ['--disable-warning=ExperimentalWarning'],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const child = { process: proc, config, file };
    children[name] = child;
    const timer = setTimeout(() => reject(new Error(`${name} did not start within 20 s`)), 20_000);
    child.onStatus = (type, payload) => {
      clearTimeout(timer);
      child.ready = type === 'ready';
      if (type === 'ready') resolve(payload);
      else reject(Object.assign(new Error(payload?.message ?? 'failed'), { code: payload?.code }));
    };
    proc.on('message', (message) => route(message, name));
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (children[name]?.process !== proc) return;
      delete children[name];
      reject(new Error(`${name} exited (code ${code})`));
      if (!stopping && child.ready) onUnexpectedExit(name, file, config, code);
    });
  });
}

/** A crashed process is restarted (at most 3 times a minute). */
async function onUnexpectedExit(name, file, config, code) {
  const now = Date.now();
  restarts[name] = restarts[name].filter((t) => now - t < 60_000);
  if (restarts[name].length >= 3) {
    if (name === 'dns') {
      warn('The DNS process keeps crashing. Stopping the demo.');
      return stop();
    }
    return warn('The dashboard keeps crashing; DNS blocking keeps working. Stop with Ctrl+C.');
  }
  restarts[name].push(now);
  warn(`The ${name === 'dns' ? 'DNS' : 'dashboard'} process stopped (code ${code}). Restarting it...`);
  try {
    await startChild(name, file, config);
    ok(`${name === 'dns' ? 'DNS' : 'Dashboard'} running again`);
  } catch (error) {
    onUnexpectedExit(name, file, config, error.message);
  }
}

// ---- state file (for npm run dns:restore) ---------------------------------------------------

function saveState(value) {
  writeFileSync(base.stateFile, JSON.stringify(value, null, 2));
}

function clearState() {
  rmSync(base.stateFile, { force: true });
}

// ---- start ---------------------------------------------------------------------------------

async function start() {
  log(`\nDNS blocker — ${DEV ? 'dev mode (port ' + base.devPort + ', nothing on this laptop is changed)' : 'demo mode'}\n`);

  if (!existsSync(base.blocklistFile)) {
    log('The block list is missing. Create it with:\n  npm run fetch-lists\n  npm run dns:build');
    process.exit(1);
  }
  const blocklist = JSON.parse(readFileSync(base.blocklistFile, 'utf8'));
  ok(`Block list: ${blocklist.blocked.length.toLocaleString('en-US')} domains (built ${new Date(blocklist.builtAt).toLocaleString()})`);

  if (!DEV && process.platform !== 'win32') {
    log('Demo mode changes Windows settings and only runs on Windows. Use npm run dns:dev here.');
    process.exit(1);
  }

  let network = null;
  if (!DEV) {
    if (existsSync(base.stateFile)) {
      warn('The last demo did not finish cleanly. Putting this laptop\'s DNS back first (Windows will ask for permission)...');
      await restore(JSON.parse(readFileSync(base.stateFile, 'utf8')), resultFile);
      clearState();
      ok('Previous settings restored');
    }
    network = await detectNetwork();
    if (!network?.ipv4.length) {
      log('No network connection found. Connect to the Wi-Fi first.');
      process.exit(1);
    }
    ok(`${network.alias}: this laptop is ${network.ipv4[0]}, router ${network.gateway ?? 'unknown'}, network type ${network.category}`);
    if (network.nodeBlockRules > 0) {
      warn('Windows Firewall has a rule BLOCKING Node.js. Phones may not reach the blocker until it is removed');
      warn('(Windows Security → Firewall → Allow an app through firewall → Node.js).');
    }
  }

  const config = {
    ...base,
    mode: DEV ? 'dev' : 'demo',
    port: DEV ? base.devPort : base.port,
    listen: DEV ? ['127.0.0.1'] : ['127.0.0.1', '::1', network.ipv4[0]],
    lanAddress: DEV ? '127.0.0.1' : network.ipv4[0],
    selfAddresses: DEV ? [] : [...network.ipv4, ...network.ipv6],
    gateway: network?.gateway ?? null,
  };

  try {
    await startChild('dns', 'dns/main.js', config);
  } catch (error) {
    explainStartFailure(error, config);
    process.exit(1);
  }
  ok(`DNS server answering on ${config.listen.join(', ')} port ${config.port}`);

  let dashboard = `http://127.0.0.1:${config.dashboardPort}`;
  try {
    dashboard = (await startChild('web', 'web/main.js', config)).url;
    ok(`Dashboard: ${dashboard}`);
  } catch (error) {
    warn(`The dashboard did not start (${error.message}). DNS blocking works anyway.`);
  }

  if (!DEV) {
    log('\n  Windows will now ask for permission to:');
    log("    - set this laptop's DNS server to the blocker (127.0.0.1)");
    log(`    - allow port 53 in the firewall for devices on this network only (${network.category} network)`);
    state = {
      startedAt: new Date().toISOString(),
      alias: network.alias,
      index: network.index,
      guid: network.guid,
      category: network.category,
      staticDns: network.staticDns, // what to put back (empty = Automatic)
      dnsBefore: network.dnsNow,
    };
    saveState(state); // first, so "npm run dns:restore" works even if we crash half-way
    try {
      await applyDemo(state, resultFile);
      systemChanged = true;
      ok('This laptop now uses the blocker');
    } catch (error) {
      clearState();
      state = null;
      log(
        error instanceof CancelledError
          ? '\n  Permission was not given, so nothing on this laptop was changed. Stopping.'
          : `\n  Changing the settings failed: ${error.message}\n  Stopping.`,
      );
      return stop();
    }
    awake = keepAwake();
    ok('The laptop will stay awake while the demo runs');
  }

  log('');
  if (DEV) {
    log(`  Try it:   nslookup -port=${config.port} doubleclick.net 127.0.0.1`);
    log(`            nslookup -port=${config.port} wikipedia.org 127.0.0.1`);
  } else {
    log(`  Point devices to ${config.lanAddress} (set it as their DNS server).`);
  }
  log(`  Dashboard: ${dashboard}`);
  log('  Press Ctrl+C to stop.\n');
  if (!args.has('--no-open')) openBrowser(dashboard);
}

function explainStartFailure(error, config) {
  log(`\n  The DNS server could not start: ${error.message}`);
  if (error.code === 'EADDRINUSE' || error.code === 'EACCES') {
    if (config.port === 53) {
      log('  Port 53 is in use by another program. On Windows that is usually Mobile hotspot or');
      log('  Internet Connection Sharing: turn the hotspot off and try again.');
    } else {
      log(`  Port ${config.port} is in use. Is another copy of the blocker running?`);
    }
  }
}

// ---- stop ----------------------------------------------------------------------------------

async function stop({ clearLogs = args.has('--clear-logs-on-stop') } = {}) {
  if (stopping) return;
  stopping = true;
  log('\nStopping...');

  if (systemChanged) {
    try {
      log("  Putting this laptop's DNS back (Windows will ask for permission)...");
      await restore(state, resultFile);
      systemChanged = false;
      clearState();
      ok(`This laptop's DNS is back to ${state.staticDns.v4.length || state.staticDns.v6.length ? 'its previous servers' : 'Automatic'}; firewall rule removed`);
    } catch (error) {
      restoreFailures++;
      const why = error instanceof CancelledError ? 'permission was not given' : error.message;
      if (restoreFailures < 2) {
        warn(`Could not put the DNS setting back: ${why}.`);
        warn('The blocker keeps running so this laptop keeps working. Press Ctrl+C to try again.');
        stopping = false;
        return;
      }
      warn(`Could not put the DNS setting back: ${why}.`);
      warn('Stopping anyway. Run "npm run dns:restore" now, or this laptop has no internet.');
    }
  }

  const stillPointing = devicesStillPointing();
  await Promise.allSettled(['dns', 'web'].map((name) => call(name, 'stop', null, 8000)));
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (const child of Object.values(children)) child.process.kill();
  awake?.kill();

  if (clearLogs) {
    try {
      const db = openDatabase(base.dbFile);
      db.exec('DELETE FROM query_log');
      db.close();
      ok('Query logs deleted');
    } catch (error) {
      warn(`Could not delete the logs: ${error.message}`);
    }
  }
  if (stillPointing.length) {
    log('\n  These devices used the blocker in the last 30 minutes. Set their DNS back to');
    log('  Automatic, or they have no internet now:');
    for (const d of stillPointing) log(`    - ${d.name || d.hostname || 'Device'} (${d.ip})`);
  }
  log('\nStopped.');
  process.exit(0);
}

function devicesStillPointing() {
  if (DEV) return [];
  try {
    const db = openDatabase(base.dbFile);
    const rows = db.prepare('SELECT ip, name, hostname FROM devices WHERE ip != ? AND last_seen >= ? ORDER BY last_seen DESC').all(SELF_ADDRESS, Date.now() - 30 * 60_000);
    db.close();
    return rows;
  } catch {
    return [];
  }
}

process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
process.on('SIGHUP', () => stop()); // terminal window closed

start().catch(async (error) => {
  log(`\n  Error: ${error.message}`);
  await stop();
});

