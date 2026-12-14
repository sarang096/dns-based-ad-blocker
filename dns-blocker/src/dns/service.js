/**
 * Puts the DNS process together: block list, devices, cache, upstreams, the resolver,
 * the network listeners and the database thread. Used by src/dns/main.js (the real
 * process) and directly by the tests and the benchmark.
 */
import { Worker } from 'node:worker_threads';
import { Blocklist } from './blocklist.js';
import { DnsCache } from './cache.js';
import { DeviceRegistry } from './devices.js';
import { Resolver } from './resolver.js';
import { listen } from './server.js';
import { LiveStats } from './stats.js';
import { Upstreams } from './upstream.js';
import { isPrivateAddress } from '../shared/network.js';

const LOG_FLUSH_MS = 1000;
const STATS_FLUSH_MS = 5000;
const CLEANUP_MS = 3_600_000;
const MAX_QUEUED_LOGS = 50_000;

export async function createDnsService(config, { onError = (e) => console.error('[dns]', e.message ?? e) } = {}) {
  const blocklist = Blocklist.fromFile(config.blocklistFile);
  const cache = new DnsCache({ maxEntries: config.cacheMaxEntries });
  const cacheLoaded = config.cacheFile ? cache.load(config.cacheFile) : 0;
  const upstreams = new Upstreams({ servers: config.upstreams, timeoutMs: config.upstreamTimeoutMs });
  const stats = new LiveStats();

  // ---- database thread -------------------------------------------------------
  const worker = new Worker(new URL('../db/writer-thread.js', import.meta.url), {
    workerData: { dbFile: config.dbFile, gateway: config.gateway },
    execArgv: ['--disable-warning=ExperimentalWarning'],
  });
  const waiting = new Map();
  let nextRequest = 1;
  const request = (type, extra = {}) =>
    new Promise((resolve) => {
      const requestId = nextRequest++;
      waiting.set(requestId, resolve);
      worker.postMessage({ type, requestId, ...extra });
    });
  worker.on('message', (message) => {
    if (message.requestId && waiting.has(message.requestId)) {
      waiting.get(message.requestId)(message);
      waiting.delete(message.requestId);
    } else if (message.type === 'devices-changed') {
      reload().catch(onError);
    } else if (message.type === 'error') {
      onError(new Error(`database: ${message.message}`));
    }
  });
  worker.on('error', onError);

  // ---- the resolver ------------------------------------------------------------
  const devices = new DeviceRegistry({
    selfAddresses: config.selfAddresses,
    onNewDevice: (ip) => worker.postMessage({ type: 'new', ip, ts: Date.now() }),
  });
  let logQueue = [];
  const resolver = new Resolver({
    blocklist,
    devices,
    cache,
    upstreams,
    stats,
    config: config.resolver,
    onLog: (entry) => {
      logQueue.push(entry);
      if (logQueue.length > MAX_QUEUED_LOGS) logQueue.shift();
    },
  });

  /** Reads devices and domain rules from the database again (after a dashboard change). */
  async function reload() {
    const state = await request('load');
    devices.load(state.devices);
    blocklist.setUserRules(state.rules);
    return { devices: state.devices.length, rules: state.rules.allow.length + state.rules.block.length };
  }

  let server;
  try {
    await upstreams.start();
    await reload();
    server = await listen({
      addresses: config.listen,
      port: config.port,
      onError,
      handler: (msg, address, transport) => {
        if (!isPrivateAddress(address)) {
          stats.refused++;
          return Promise.resolve(null); // never answer the internet (open-resolver protection)
        }
        return resolver.handle(msg, address, transport);
      },
    });
  } catch (error) {
    // e.g. port 53 already in use: close what was opened so far, then report it.
    upstreams.close();
    await worker.terminate();
    throw error;
  }

  // ---- background work (never on the answering path) ----------------------------
  const flushLogs = () => {
    if (logQueue.length === 0) return;
    worker.postMessage({ type: 'logs', entries: logQueue });
    logQueue = [];
  };
  const flushStats = () => {
    const counts = stats.takeDeviceCounts();
    if (counts.length) worker.postMessage({ type: 'stats', counts });
  };
  const cleanup = () => worker.postMessage({ type: 'cleanup', retentionDays: config.logRetentionDays });
  const timers = [setInterval(flushLogs, LOG_FLUSH_MS), setInterval(flushStats, STATS_FLUSH_MS), setInterval(cleanup, CLEANUP_MS)];
  cleanup();

  return {
    bound: server.bound,
    reload,
    status() {
      return {
        ...stats.snapshot(),
        cache: { entries: cache.size, loadedFromDisk: cacheLoaded },
        upstreams: upstreams.stats(),
        blocklist: blocklist.info,
        listening: server.bound,
        process: { rssMB: Math.round(process.memoryUsage().rss / 1e6), cpuMicros: process.cpuUsage().user + process.cpuUsage().system },
      };
    },
    clearCache() {
      cache.clear();
    },
    flush() {
      flushLogs();
      flushStats();
    },
    async stop() {
      timers.forEach(clearInterval);
      server.close();
      flushLogs();
      flushStats();
      let saved = 0;
      if (config.cacheFile) {
        try {
          saved = cache.save(config.cacheFile);
        } catch (error) {
          onError(error);
        }
      }
      upstreams.close();
      await request('close');
      await worker.terminate();
      return { cacheSaved: saved };
    },
  };
}
