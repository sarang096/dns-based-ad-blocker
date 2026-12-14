/**
 * The DNS process's database thread. All database work of the DNS process happens here,
 * on a separate thread, so answering DNS questions never waits for the disk (plan §4).
 *
 * Messages from the DNS thread:
 *   load     -> reply with devices and domain rules
 *   logs     -> insert a batch of query-log rows (one transaction)
 *   stats    -> add per-device counts to hourly_stats, update last_seen
 *   new      -> a device asked for the first time: create it and try to identify it
 *   cleanup  -> delete logs older than the retention period, and devices not seen for 30 days
 *   close    -> close the database
 */
import { parentPort, workerData } from 'node:worker_threads';
import { hourStart, openDatabase, transaction } from './database.js';
import { lookupHostname, lookupMac } from './identify.js';
import { SELF_ADDRESS } from '../dns/devices.js';

const db = openDatabase(workerData.dbFile);
const gateway = workerData.gateway ?? null;

const sql = {
  deviceByIp: db.prepare('SELECT id FROM devices WHERE ip = ?'),
  insertDevice: db.prepare('INSERT INTO devices (ip, name, first_seen, last_seen) VALUES (?, ?, ?, ?)'),
  insertLog: db.prepare('INSERT INTO query_log (ts, device_id, name, type, action, ms) VALUES (?, ?, ?, ?, ?, ?)'),
  addStats: db.prepare(`INSERT INTO hourly_stats (hour, device_id, queries, blocked) VALUES (?, ?, ?, ?)
    ON CONFLICT(hour, device_id) DO UPDATE SET queries = queries + excluded.queries, blocked = blocked + excluded.blocked`),
  touch: db.prepare('UPDATE devices SET last_seen = max(last_seen, ?) WHERE id = ?'),
  devices: db.prepare('SELECT ip, paused_until FROM devices'),
  rules: db.prepare('SELECT domain, kind FROM domain_rules'),
  setIdentity: db.prepare('UPDATE devices SET mac = coalesce(?, mac), hostname = coalesce(?, hostname) WHERE id = ?'),
  sameMac: db.prepare('SELECT id FROM devices WHERE mac = ? AND id != ?'),
  moveLogs: db.prepare('UPDATE query_log SET device_id = ? WHERE device_id = ?'),
  mergeStats: db.prepare(`INSERT INTO hourly_stats (hour, device_id, queries, blocked)
    SELECT hour, ?, queries, blocked FROM hourly_stats WHERE device_id = ? AND true
    ON CONFLICT(hour, device_id) DO UPDATE SET queries = queries + excluded.queries, blocked = blocked + excluded.blocked`),
  deleteDevice: db.prepare('DELETE FROM devices WHERE id = ?'),
  moveDevice: db.prepare('UPDATE devices SET ip = ?, last_seen = max(last_seen, ?) WHERE id = ?'),
  deleteOldLogs: db.prepare('DELETE FROM query_log WHERE ts < ?'),
  deleteOldDevices: db.prepare('DELETE FROM devices WHERE last_seen < ? AND ip != ?'),
};

/** The device row for an address, created if it doesn't exist yet. */
function deviceId(ip, ts) {
  const row = sql.deviceByIp.get(ip);
  if (row) return row.id;
  const name = ip === SELF_ADDRESS ? 'This laptop' : null;
  return Number(sql.insertDevice.run(ip, name, ts, ts).lastInsertRowid);
}

function state() {
  const rules = sql.rules.all();
  return {
    devices: sql.devices.all(),
    rules: {
      allow: rules.filter((r) => r.kind === 'allow').map((r) => r.domain),
      block: rules.filter((r) => r.kind === 'block').map((r) => r.domain),
    },
  };
}

/**
 * Finds out the MAC address and host name of a new device. If its MAC matches a device
 * we already know (same phone, new address), the old device takes over the new address
 * and keeps its name and history, and the temporary entry is merged into it.
 */
async function identify(ip) {
  if (ip === SELF_ADDRESS || ip.includes(':')) return;
  const [mac, hostname] = await Promise.all([lookupMac(ip), lookupHostname(ip, gateway)]);
  const row = sql.deviceByIp.get(ip);
  if (!row) return;
  sql.setIdentity.run(mac, hostname, row.id);
  if (!mac) return;
  const known = sql.sameMac.get(mac, row.id);
  if (!known) return;
  transaction(db, () => {
    sql.moveLogs.run(known.id, row.id);
    sql.mergeStats.run(known.id, row.id);
    sql.deleteDevice.run(row.id);
    sql.moveDevice.run(ip, Date.now(), known.id);
  });
  parentPort.postMessage({ type: 'devices-changed' });
}

const handlers = {
  load: ({ requestId }) => parentPort.postMessage({ type: 'state', requestId, ...state() }),

  logs: ({ entries }) =>
    transaction(db, () => {
      for (const e of entries) sql.insertLog.run(e.ts, deviceId(e.ip, e.ts), e.name, e.type, e.action, e.ms);
    }),

  stats: ({ counts }) =>
    transaction(db, () => {
      for (const c of counts) {
        const id = deviceId(c.ip, c.lastSeen);
        sql.addStats.run(hourStart(c.lastSeen), id, c.queries, c.blocked);
        sql.touch.run(c.lastSeen, id);
      }
    }),

  new: ({ ip, ts }) => {
    deviceId(ip, ts);
    identify(ip).catch(() => {});
  },

  cleanup: ({ retentionDays }) => {
    sql.deleteOldLogs.run(Date.now() - retentionDays * 86_400_000);
    const { changes } = sql.deleteOldDevices.run(Date.now() - 30 * 86_400_000, SELF_ADDRESS);
    if (changes > 0) parentPort.postMessage({ type: 'devices-changed' });
  },

  close: ({ requestId }) => {
    db.close();
    parentPort.postMessage({ type: 'closed', requestId });
  },
};

parentPort.on('message', (message) => {
  try {
    handlers[message.type]?.(message);
  } catch (error) {
    parentPort.postMessage({ type: 'error', message: `${message.type}: ${error.message}` });
  }
});
