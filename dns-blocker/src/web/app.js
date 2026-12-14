/**
 * The dashboard's web server (API + pages). Runs in its own process, so database
 * queries for the dashboard never slow down DNS answers (plan §4).
 *
 * It only listens on 127.0.0.1, so only this laptop can open it; friends on the Wi-Fi
 * can't. Two more checks stop web pages from using it behind your back:
 *   - Host check: a request must be addressed to 127.0.0.1 / localhost (blocks "DNS
 *     rebinding", where a site makes its own name point at 127.0.0.1);
 *   - changes (POST, PATCH, DELETE) must come from the dashboard itself (Origin check)
 *     and be JSON, which a form on another site can't send.
 */
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hourStart } from '../db/database.js';
import { isRandomMac } from '../db/identify.js';
import { SELF_ADDRESS } from '../dns/devices.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const HOUR = 3_600_000;
const STILL_POINTING_MS = 30 * 60_000; // seen in the last 30 minutes
const BLOCKED_ACTIONS = "('blocked', 'cname-blocked')";

/**
 * @param {object} options
 * @param {import('node:sqlite').DatabaseSync} options.db
 * @param {{call: Function}} options.rpc  messages to the DNS process and the launcher
 * @param {object} options.config
 */
export function createApp({ db, rpc, config }) {
  const app = express();
  const port = config.dashboardPort;
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));

  const sql = {
    todayTotals: db.prepare('SELECT coalesce(sum(queries), 0) AS queries, coalesce(sum(blocked), 0) AS blocked FROM hourly_stats WHERE hour >= ?'),
    hourly: db.prepare('SELECT hour, sum(queries) AS queries, sum(blocked) AS blocked FROM hourly_stats WHERE hour >= ? GROUP BY hour'),
    topBlocked: db.prepare(
      `SELECT name, count(*) AS count FROM query_log WHERE ts >= ? AND action IN ${BLOCKED_ACTIONS} GROUP BY name ORDER BY count DESC, name LIMIT ?`,
    ),
    devices: db.prepare(
      `SELECT d.*, coalesce(sum(s.queries), 0) AS today_queries, coalesce(sum(s.blocked), 0) AS today_blocked
       FROM devices d LEFT JOIN hourly_stats s ON s.device_id = d.id AND s.hour >= ?
       GROUP BY d.id ORDER BY d.last_seen DESC`,
    ),
    device: db.prepare('SELECT * FROM devices WHERE id = ?'),
    rename: db.prepare('UPDATE devices SET name = ? WHERE id = ?'),
    pause: db.prepare('UPDATE devices SET paused_until = ? WHERE id = ?'),
    forget: db.prepare('DELETE FROM devices WHERE id = ?'),
    deviceLog: db.prepare('SELECT ts, name, type, action, ms FROM query_log WHERE device_id = ? ORDER BY ts DESC, id DESC LIMIT ?'),
    deviceLogBlocked: db.prepare(
      `SELECT ts, name, type, action, ms FROM query_log WHERE device_id = ? AND action IN ${BLOCKED_ACTIONS} ORDER BY ts DESC, id DESC LIMIT ?`,
    ),
    rules: db.prepare('SELECT domain, kind, created_at FROM domain_rules ORDER BY created_at DESC, domain'),
    addRule: db.prepare(
      'INSERT INTO domain_rules (domain, kind, created_at) VALUES (?, ?, ?) ON CONFLICT(domain) DO UPDATE SET kind = excluded.kind, created_at = excluded.created_at',
    ),
    deleteRule: db.prepare('DELETE FROM domain_rules WHERE domain = ?'),
    stillPointing: db.prepare('SELECT * FROM devices WHERE ip != ? AND last_seen >= ? ORDER BY last_seen DESC'),
    clearLogs: db.prepare('DELETE FROM query_log'),
  };

  /** Asks the DNS process to re-read devices and rules. Never fails the request. */
  const reloadDns = () => rpc.call('dns', 'reload', null, 3000).catch(() => null);

  app.disable('x-powered-by');
  app.set('etag', false);

  app.use((req, res, next) => {
    if (!allowedHosts.has(req.headers.host)) return res.status(403).send('Open the dashboard at http://127.0.0.1:' + port);
    res.set({
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && !allowedOrigins.has(origin)) return res.status(403).json({ error: 'Not allowed from another site' });
      const hasBody = Number(req.headers['content-length'] ?? 0) > 0;
      if (hasBody && !req.is('application/json')) return res.status(415).json({ error: 'Send JSON' });
    }
    next();
  });
  app.use(express.json({ limit: '10kb' }));

  // ---- overview ----------------------------------------------------------------
  app.get('/api/overview', async (req, res) => {
    const now = Date.now();
    const today = startOfToday(now);
    const first = hourStart(now) - 23 * HOUR;
    const byHour = new Map(sql.hourly.all(first).map((r) => [Number(r.hour), r]));
    const hourly = [];
    for (let hour = first; hour <= hourStart(now); hour += HOUR) {
      const row = byHour.get(hour);
      hourly.push({ hour, queries: Number(row?.queries ?? 0), blocked: Number(row?.blocked ?? 0) });
    }
    const totals = sql.todayTotals.get(today);
    res.json({
      mode: config.mode,
      address: config.lanAddress ?? null,
      dnsPort: config.port,
      live: await rpc.call('dns', 'status', null, 1500).catch(() => null),
      today: { queries: Number(totals.queries), blocked: Number(totals.blocked) },
      hourly,
      topBlocked: sql.topBlocked.all(today, 10).map((r) => ({ name: r.name, count: Number(r.count) })),
    });
  });

  // ---- devices -----------------------------------------------------------------
  app.get('/api/devices', (req, res) => {
    res.json(sql.devices.all(startOfToday(Date.now())).map(deviceJson));
  });

  app.patch('/api/devices/:id', async (req, res) => {
    const device = sql.device.get(Number(req.params.id));
    if (!device) return res.status(404).json({ error: 'No such device' });
    const { name, pauseMinutes } = req.body ?? {};
    if (name !== undefined) {
      if (name !== null && (typeof name !== 'string' || name.length > 60)) return res.status(400).json({ error: 'Name: up to 60 characters' });
      sql.rename.run(name?.trim() || null, device.id);
    }
    if (pauseMinutes !== undefined) {
      if (!Number.isFinite(pauseMinutes) || pauseMinutes < 0 || pauseMinutes > 24 * 60) {
        return res.status(400).json({ error: 'pauseMinutes: 0 to 1440' });
      }
      sql.pause.run(pauseMinutes === 0 ? 0 : Date.now() + pauseMinutes * 60_000, device.id);
      await reloadDns();
    }
    res.json(deviceJson(sql.device.get(device.id)));
  });

  app.delete('/api/devices/:id', async (req, res) => {
    const result = sql.forget.run(Number(req.params.id));
    if (result.changes === 0) return res.status(404).json({ error: 'No such device' });
    await reloadDns();
    res.json({ ok: true });
  });

  app.get('/api/devices/:id/log', (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const statement = req.query.filter === 'blocked' ? sql.deviceLogBlocked : sql.deviceLog;
    res.json(statement.all(Number(req.params.id), limit).map((r) => ({ ...r, ts: Number(r.ts) })));
  });

  app.get('/api/still-pointing', (req, res) => {
    res.json(sql.stillPointing.all(SELF_ADDRESS, Date.now() - STILL_POINTING_MS).map(deviceJson));
  });

  // ---- domain rules --------------------------------------------------------------
  app.get('/api/rules', (req, res) => {
    res.json(sql.rules.all().map((r) => ({ domain: r.domain, kind: r.kind, createdAt: Number(r.created_at) })));
  });

  app.post('/api/rules', async (req, res) => {
    const { domain, kind } = req.body ?? {};
    const clean = cleanDomain(domain);
    if (!clean) return res.status(400).json({ error: 'Enter a domain such as ads.example.com' });
    if (kind !== 'allow' && kind !== 'block') return res.status(400).json({ error: 'kind must be allow or block' });
    sql.addRule.run(clean, kind, Date.now());
    await reloadDns();
    res.json({ domain: clean, kind });
  });

  app.delete('/api/rules/:domain', async (req, res) => {
    sql.deleteRule.run(String(req.params.domain).toLowerCase());
    await reloadDns();
    res.json({ ok: true });
  });

  // ---- maintenance ---------------------------------------------------------------
  app.post('/api/logs/clear', (req, res) => {
    const { changes } = sql.clearLogs.run();
    res.json({ deleted: Number(changes) });
  });

  app.post('/api/cache/clear', async (req, res) => {
    await rpc.call('dns', 'clear-cache', null, 3000);
    res.json({ ok: true });
  });

  app.post('/api/stop', async (req, res) => {
    await rpc.call('launcher', 'stop', { clearLogs: Boolean(req.body?.clearLogs) }, 3000);
    res.json({ ok: true });
  });

  app.use(express.static(PUBLIC_DIR, { index: 'index.html', etag: false }));

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    res.status(error.status ?? 500).json({ error: error.expose ? error.message : `Something went wrong: ${error.message}` });
  });

  return app;
}

function deviceJson(d) {
  return {
    id: Number(d.id),
    ip: d.ip,
    name: d.name,
    hostname: d.hostname,
    mac: d.mac,
    randomMac: isRandomMac(d.mac),
    isThisLaptop: d.ip === SELF_ADDRESS,
    pausedUntil: Number(d.paused_until),
    firstSeen: Number(d.first_seen),
    lastSeen: Number(d.last_seen),
    today: { queries: Number(d.today_queries ?? 0), blocked: Number(d.today_blocked ?? 0) },
  };
}

function startOfToday(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "https://Ads.Example.com/x" or "||ads.example.com^" -> "ads.example.com"; null if not a domain. */
export function cleanDomain(input) {
  if (typeof input !== 'string') return null;
  let text = input.trim().toLowerCase().replace(/^\|\|/, '').replace(/\^$/, '').replace(/^\*\./, '');
  if (!text || text.length > 253) return null;
  try {
    text = new URL(text.includes('://') ? text : `http://${text}`).hostname; // also turns ü into punycode
  } catch {
    return null;
  }
  text = text.replace(/\.$/, '');
  return /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(text) ? text : null;
}
