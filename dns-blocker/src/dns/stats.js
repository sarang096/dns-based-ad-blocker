/**
 * Live numbers for the dashboard (answer times, cache hit rate, counts). Kept in memory;
 * per-device counts are handed to the database every few seconds.
 */

const RING_SIZE = 2048;

/** Remembers the last RING_SIZE answer times (in ms) to report average and 95th percentile. */
class TimeRing {
  #values = new Float64Array(RING_SIZE);
  #count = 0;

  add(ms) {
    this.#values[this.#count % RING_SIZE] = ms;
    this.#count++;
  }

  summary() {
    const n = Math.min(this.#count, RING_SIZE);
    if (n === 0) return { avgMs: null, p95Ms: null, samples: 0 };
    const sorted = Array.from(this.#values.subarray(0, n)).sort((a, b) => a - b);
    const avg = sorted.reduce((s, v) => s + v, 0) / n;
    return { avgMs: round(avg), p95Ms: round(sorted[Math.min(n - 1, Math.floor(n * 0.95))]), samples: n };
  }
}

const round = (ms) => Math.round(ms * 1000) / 1000;

/** "fast" answers never wait for the internet: blocked, cached, stale and local ones. */
const FAST_ACTIONS = new Set(['blocked', 'cname-blocked', 'cached', 'stale', 'local']);

export class LiveStats {
  #deviceCounts = new Map(); // ip -> { queries, blocked, lastSeen } since the last hand-over

  constructor() {
    this.startedAt = Date.now();
    this.queries = 0;
    this.actions = { blocked: 0, 'cname-blocked': 0, cached: 0, stale: 0, forwarded: 0, local: 0, failed: 0 };
    this.malformed = 0;
    this.refused = 0;
    this.fast = new TimeRing();
    this.upstreamPath = new TimeRing();
  }

  record(ip, action, ms, now) {
    this.queries++;
    this.actions[action] = (this.actions[action] ?? 0) + 1;
    (FAST_ACTIONS.has(action) ? this.fast : this.upstreamPath).add(ms);

    let counts = this.#deviceCounts.get(ip);
    if (!counts) this.#deviceCounts.set(ip, (counts = { queries: 0, blocked: 0, lastSeen: now }));
    counts.queries++;
    if (action === 'blocked' || action === 'cname-blocked') counts.blocked++;
    counts.lastSeen = now;
  }

  /** Per-device counts since the last call (for the database), then starts again. */
  takeDeviceCounts() {
    const out = [...this.#deviceCounts].map(([ip, c]) => ({ ip, ...c }));
    this.#deviceCounts.clear();
    return out;
  }

  snapshot() {
    const a = this.actions;
    const cacheable = a.cached + a.stale + a.forwarded;
    return {
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      queries: this.queries,
      blocked: a.blocked + a['cname-blocked'],
      actions: { ...a },
      malformed: this.malformed,
      refused: this.refused,
      cacheHitRate: cacheable === 0 ? null : round((a.cached + a.stale) / cacheable),
      fast: this.fast.summary(),
      upstreamPath: this.upstreamPath.summary(),
    };
  }
}
