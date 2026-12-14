/**
 * Answer cache.
 *
 * Every answer from the upstream comes with a TTL ("valid for N seconds"). We keep it for
 * that long, so asking again costs nothing. Extra tricks to avoid waiting (plan §5):
 *   - serve-stale: a recently expired answer is still served at once (with a 30 s TTL)
 *     while a fresh one is fetched in the background (RFC 8767);
 *   - prefetch: popular answers are refreshed just before they expire;
 *   - least-recently-used entries are dropped when the cache is full.
 * A JavaScript Map remembers insertion order, so "delete + set" on every hit keeps the
 * least recently used entries at the front, ready to be evicted.
 */
import { readFileSync, writeFileSync } from 'node:fs';

export class DnsCache {
  #map = new Map();

  constructor({ maxEntries = 50_000, maxTtl = 86_400, negativeTtlMax = 300, negativeTtlDefault = 60 } = {}) {
    this.maxEntries = maxEntries;
    this.maxTtl = maxTtl;
    this.negativeTtlMax = negativeTtlMax;
    this.negativeTtlDefault = negativeTtlDefault;
  }

  static key(question, dnssecOk = false) {
    return `${question.name}|${question.type}|${question.cls}|${dnssecOk ? 1 : 0}`;
  }

  get size() {
    return this.#map.size;
  }

  /** Looks up an entry and marks it as recently used. */
  get(key) {
    const entry = this.#map.get(key);
    if (entry) {
      this.#map.delete(key);
      this.#map.set(key, entry);
      entry.hits++;
    }
    return entry;
  }

  set(key, entry) {
    this.#map.delete(key);
    this.#map.set(key, entry);
    while (this.#map.size > this.maxEntries) {
      this.#map.delete(this.#map.keys().next().value); // the least recently used
    }
  }

  clear() {
    this.#map.clear();
  }

  /** How long a scanned upstream answer may be cached (0 = don't cache). */
  lifetimeFor(scan) {
    if (scan.rcode === 0 && scan.answerCount > 0) return Math.min(scan.minTtl ?? 0, this.maxTtl);
    if (scan.rcode === 0 || scan.rcode === 3) {
      // NODATA or NXDOMAIN ("negative" answers): RFC 2308.
      return Math.min(scan.negativeTtl ?? this.negativeTtlDefault, this.negativeTtlMax);
    }
    return 0; // SERVFAIL, REFUSED, ...: never cached
  }

  /** fresh = still valid; otherwise how many seconds ago it expired. */
  static state(entry, now) {
    const ageSeconds = Math.floor((now - entry.storedAt) / 1000);
    const expiredFor = ageSeconds - entry.lifetime;
    return { ageSeconds, fresh: expiredFor < 0, expiredFor };
  }

  /** Saves entries to disk so the next demo starts with a warm cache. */
  save(file) {
    const rows = [];
    for (const [key, e] of this.#map) {
      rows.push([key, e.buf.toString('base64'), e.questionEnd, e.ttlOffsets, e.ttls, e.storedAt, e.lifetime, e.cnameTargets, e.rcode]);
    }
    writeFileSync(file, JSON.stringify(rows));
    return rows.length;
  }

  load(file, { maxAgeSeconds = 86_400 } = {}) {
    let rows;
    try {
      rows = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return 0; // no saved cache yet, or unreadable: start empty
    }
    const now = Date.now();
    let loaded = 0;
    for (const [key, b64, questionEnd, ttlOffsets, ttls, storedAt, lifetime, cnameTargets, rcode] of rows) {
      if ((now - storedAt) / 1000 - lifetime > maxAgeSeconds) continue; // too old to ever serve
      this.set(key, { buf: Buffer.from(b64, 'base64'), questionEnd, ttlOffsets, ttls, storedAt, lifetime, cnameTargets, rcode, hits: 0 });
      loaded++;
    }
    return loaded;
  }
}
