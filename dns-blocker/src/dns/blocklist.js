/**
 * Decides whether a domain is blocked. Everything is in memory: checking a name costs a
 * handful of hash-set lookups (microseconds), so it never slows an answer down.
 */
import { readFileSync } from 'node:fs';
import { NEVER_BLOCK } from './special-names.js';

/**
 * A set of domains where an entry also covers its subdomains: if "example.com" is in the
 * set, "ads.example.com" matches too. match() walks up the name one label at a time:
 *   a.ads.example.com -> ads.example.com -> example.com -> com
 */
export class DomainSet {
  #set = new Set();

  constructor(domains = []) {
    for (const domain of domains) this.add(domain);
  }

  add(domain) {
    this.#set.add(normalizeName(domain));
  }

  has(domain) {
    return this.#set.has(domain);
  }

  get size() {
    return this.#set.size;
  }

  values() {
    return this.#set.values();
  }

  /** The entry that covers `name` (the name itself or a parent), or null. */
  match(name) {
    let candidate = name;
    for (;;) {
      if (this.#set.has(candidate)) return candidate;
      const dot = candidate.indexOf('.');
      if (dot === -1) return null;
      candidate = candidate.slice(dot + 1);
    }
  }
}

export class Blocklist {
  constructor({ blocked = [], exceptions = [] } = {}) {
    this.listBlocked = new DomainSet(blocked); // from EasyList / EasyPrivacy
    this.listExceptions = new DomainSet(exceptions); // @@||domain^ in the lists
    this.neverBlock = new DomainSet(NEVER_BLOCK);
    this.userAllow = new DomainSet(); // "Allow this domain" on the dashboard
    this.userBlock = new DomainSet(); // extra domains the user blocks
  }

  static fromFile(file) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const list = new Blocklist({ blocked: data.blocked, exceptions: data.exceptions });
    list.info = { builtAt: data.builtAt, sources: data.sources, domains: data.blocked.length };
    return list;
  }

  setUserRules({ allow = [], block = [] }) {
    this.userAllow = new DomainSet(allow);
    this.userBlock = new DomainSet(block);
  }

  /**
   * Returns the rule that blocks `name`, or null if it may be resolved normally.
   * Order matters: the user's own "allow" wins over everything, then the built-in
   * never-block list, then the user's own blocks, then the lists' exceptions and blocks.
   */
  check(name) {
    if (this.userAllow.match(name) || this.neverBlock.match(name)) return null;
    const userBlocked = this.userBlock.match(name);
    if (userBlocked) return userBlocked;
    if (this.listExceptions.match(name)) return null;
    return this.listBlocked.match(name);
  }
}

/** Lower case, no trailing dot. DNS names are case-insensitive. */
export function normalizeName(name) {
  return name.toLowerCase().replace(/\.$/, '');
}
