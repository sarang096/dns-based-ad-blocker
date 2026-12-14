/**
 * Settings, with defaults. A file dns-blocker/config.json (optional) can override them,
 * for example:  { "upstreams": ["1.1.1.1", "9.9.9.9"], "dashboardPort": 8060 }
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DNS_BLOCKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(DNS_BLOCKER_DIR, 'data');

export const DEFAULTS = {
  dataDir: DATA_DIR,
  listen: ['127.0.0.1'], // the demo command adds ::1 and the Wi-Fi address
  port: 53,
  devPort: 5300, // used by "npm run dns:dev" (5353 is taken by Windows for mDNS)
  upstreams: ['1.1.1.1', '8.8.8.8'],
  upstreamTimeoutMs: 1000,
  cacheMaxEntries: 50_000,
  logRetentionDays: 7,
  dashboardPort: 8053,
  gateway: null, // the router; used to look up device names
  selfAddresses: [], // this laptop's own addresses (count as "This laptop")
  resolver: {}, // overrides for RESOLVER_DEFAULTS in src/dns/resolver.js
};

export function loadConfig(overrides = {}) {
  const file = path.join(DNS_BLOCKER_DIR, 'config.json');
  const fromFile = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  // Used by the tests to run the launcher in a temporary folder on other ports.
  const fromEnv = process.env.DNS_BLOCKER_OVERRIDES ? JSON.parse(process.env.DNS_BLOCKER_OVERRIDES) : {};
  const config = { ...DEFAULTS, ...fromFile, ...fromEnv, ...overrides };
  return withPaths(config);
}

export function withPaths(config) {
  const dir = config.dataDir;
  return {
    blocklistFile: path.join(DATA_DIR, 'blocklist.json'),
    dbFile: path.join(dir, 'blocker.db'),
    cacheFile: path.join(dir, 'cache.json'),
    stateFile: path.join(dir, 'demo-state.json'),
    ...config,
  };
}
