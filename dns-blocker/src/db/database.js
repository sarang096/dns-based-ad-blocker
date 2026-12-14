/**
 * The SQLite database (one file, dns-blocker/data/blocker.db), used by both the DNS
 * process (through its writer thread) and the dashboard process.
 *
 * WAL mode lets one process write while the other reads, and busy_timeout makes a
 * process wait a moment instead of failing if the other one is writing.
 */
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
  id           INTEGER PRIMARY KEY,
  ip           TEXT    NOT NULL UNIQUE,
  name         TEXT,                        -- given on the dashboard
  hostname     TEXT,                        -- name the router knows it by, if any
  mac          TEXT,                        -- from the laptop's ARP table
  paused_until INTEGER NOT NULL DEFAULT 0,  -- "pause for 10 minutes" (ms timestamp)
  first_seen   INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS domain_rules (
  domain     TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('allow', 'block')),
  created_at INTEGER NOT NULL
);

-- Every question. Only devices someone pointed at the blocker ever reach it (plan §6.5).
CREATE TABLE IF NOT EXISTS query_log (
  id        INTEGER PRIMARY KEY,
  ts        INTEGER NOT NULL,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  name      TEXT    NOT NULL,
  type      TEXT    NOT NULL,
  action    TEXT    NOT NULL,   -- blocked, cname-blocked, cached, stale, forwarded, local, failed
  ms        REAL    NOT NULL
);
CREATE INDEX IF NOT EXISTS query_log_device_ts ON query_log (device_id, ts);
CREATE INDEX IF NOT EXISTS query_log_ts ON query_log (ts);

-- Counts per device, per hour: small and fast to read.
CREATE TABLE IF NOT EXISTS hourly_stats (
  hour      INTEGER NOT NULL,   -- start of the hour in local time (ms timestamp)
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  queries   INTEGER NOT NULL DEFAULT 0,
  blocked   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, device_id)
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

/** Runs fn inside one transaction: many inserts become one disk write. */
export function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Start of the local hour that `ts` falls in. */
export function hourStart(ts) {
  const d = new Date(ts);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

export function getSetting(db, key, fallback = null) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? fallback;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
