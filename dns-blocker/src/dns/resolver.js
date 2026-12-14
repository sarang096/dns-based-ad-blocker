/**
 * The decision for every question a device asks (plan §1):
 *
 *   1. malformed?                          -> ignore it
 *   2. a local name (printer.local, ...)?  -> "no such domain", answered here
 *   3. blocked name (device not paused)?   -> 0.0.0.0, answered here      <- the blocking
 *   4. otherwise                           -> cache, or ask the upstreams
 *   5. the answer is an alias (CNAME) of a blocked name (device not paused) -> blocked too
 *
 * Steps 1–3 and cache hits use only memory, so they take microseconds.
 */
import { DnsCache } from './cache.js';
import { BYPASS_CANARIES, isLocalName } from './special-names.js';
import {
  blockedResponse,
  buildResponse,
  parseQuery,
  RCODE,
  renderCached,
  stripTrailingOpt,
  truncatedResponse,
  typeName,
} from './wire.js';

export const RESOLVER_DEFAULTS = {
  blockedTtl: 10, // short, so un-blocking works within seconds during a demo
  staleTtl: 30, // TTL given to a stale answer while a fresh one is fetched (RFC 8767)
  staleImmediateSec: 600, // expired less than 10 min ago: serve stale at once
  staleFallbackMs: 1800, // expired longer ago: wait this long for the upstream, then serve stale
  maxStaleSec: 86_400, // never serve anything that expired more than a day ago
  totalTimeoutMs: 2000, // never keep a device waiting longer than this
  prefetchFraction: 0.1, // refresh popular entries in the last 10 % of their life
  prefetchMinHits: 2,
};

export class Resolver {
  #inflight = new Map(); // cache key -> promise of the upstream answer (coalescing)

  constructor({ blocklist, devices, cache, upstreams, stats, onLog = () => {}, config = {} }) {
    this.blocklist = blocklist;
    this.devices = devices;
    this.cache = cache;
    this.upstreams = upstreams;
    this.stats = stats;
    this.onLog = onLog;
    this.config = { ...RESOLVER_DEFAULTS, ...config };
  }

  /** @returns {Promise<Buffer|null>} the reply, or null to send nothing */
  async handle(buf, address, transport) {
    const started = performance.now();
    let query;
    try {
      query = parseQuery(buf);
    } catch {
      this.stats.malformed++;
      return null;
    }
    if (query.opcode !== 0) return buildResponse(query, { rcode: RCODE.NOTIMP });
    if (!query.question) return buildResponse(query, { rcode: RCODE.FORMERR });

    const now = Date.now();
    const device = this.devices.lookup(address);
    const blocking = this.devices.isBlocking(device, now);
    const { name, type } = query.question;

    let action;
    let response;
    if (isLocalName(name)) {
      action = 'local';
      response = buildResponse(query, { rcode: RCODE.NXDOMAIN, authoritative: true });
    } else if (blocking && BYPASS_CANARIES.has(name)) {
      action = 'blocked';
      response = buildResponse(query, { rcode: RCODE.NXDOMAIN });
    } else if (blocking && this.blocklist.check(name)) {
      action = 'blocked';
      response = blockedResponse(query, this.config.blockedTtl);
    } else {
      const result = await this.#resolve(query, now);
      if (!result) {
        action = 'failed';
        response = buildResponse(query, { rcode: RCODE.SERVFAIL });
      } else if (blocking && result.entry.cnameTargets.some((t) => this.blocklist.check(t))) {
        action = 'cname-blocked';
        response = blockedResponse(query, this.config.blockedTtl);
      } else {
        action = result.source;
        response = renderCached(result.entry, query, {
          ageSeconds: result.ageSeconds ?? 0,
          fixedTtl: result.source === 'stale' ? this.config.staleTtl : null,
        });
      }
    }

    if (transport === 'udp') response = fitUdp(response, query);
    const ms = performance.now() - started;
    this.stats.record(device.ip, action, ms, now);
    this.onLog({ ts: now, ip: device.ip, name, type: typeName(type), action, ms });
    return response;
  }

  async #resolve(query, now) {
    const { question } = query;
    const dnssecOk = query.edns?.dnssecOk ?? false;
    const key = DnsCache.key(question, dnssecOk);
    const entry = this.cache.get(key);
    const c = this.config;

    if (entry) {
      const state = DnsCache.state(entry, now);
      if (state.fresh) {
        const remaining = entry.lifetime - state.ageSeconds;
        if (entry.hits >= c.prefetchMinHits && entry.lifetime >= 10 && remaining <= entry.lifetime * c.prefetchFraction) {
          this.#refresh(key, question, dnssecOk); // prefetch in the background
        }
        return { entry, source: 'cached', ageSeconds: state.ageSeconds };
      }
      if (state.expiredFor <= c.staleImmediateSec) {
        this.#refresh(key, question, dnssecOk); // serve stale now, refresh in the background
        return { entry, source: 'stale' };
      }
      const fresh = await this.#fetch(key, question, dnssecOk, c.staleFallbackMs).catch(() => null);
      if (fresh) return { entry: fresh, source: 'forwarded', ageSeconds: 0 };
      if (state.expiredFor <= c.maxStaleSec) return { entry, source: 'stale' };
      return null;
    }

    const fresh = await this.#fetch(key, question, dnssecOk, c.totalTimeoutMs).catch(() => null);
    return fresh ? { entry: fresh, source: 'forwarded', ageSeconds: 0 } : null;
  }

  #refresh(key, question, dnssecOk) {
    this.#fetch(key, question, dnssecOk, this.config.totalTimeoutMs).catch(() => {});
  }

  /**
   * Gets a fresh answer from the upstreams. If the same question is already on its way,
   * we wait for that one instead of asking again (coalescing). The caller only waits
   * `waitMs`; the upstream request itself continues and still fills the cache.
   */
  #fetch(key, question, dnssecOk, waitMs) {
    let promise = this.#inflight.get(key);
    if (!promise) {
      promise = this.upstreams
        .query(question, { dnssecOk })
        .then(({ buf, scan }) => {
          const stored = stripTrailingOpt(buf, scan.optStart);
          const entry = {
            buf: stored,
            questionEnd: scan.questionEnd,
            ttlOffsets: scan.ttlOffsets,
            ttls: scan.ttlOffsets.map((offset) => stored.readUInt32BE(offset)),
            storedAt: Date.now(),
            lifetime: this.cache.lifetimeFor(scan),
            cnameTargets: scan.cnameTargets,
            rcode: scan.rcode,
            hits: 0,
          };
          if (entry.lifetime > 0) this.cache.set(key, entry);
          return entry;
        })
        .finally(() => this.#inflight.delete(key));
      this.#inflight.set(key, promise);
    }
    return withTimeout(promise, waitMs);
  }
}

/** Devices say how big a UDP answer they accept (512 bytes without EDNS). */
function fitUdp(response, query) {
  const limit = query.edns ? Math.max(512, Math.min(query.edns.udpSize, 4096)) : 512;
  return response.length > limit ? truncatedResponse(query) : response;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
