/**
 * Builds the DNS block list from Adblock Plus-style lists (EasyList, EasyPrivacy, the
 * AdGuard DNS filter, ours).
 *
 * A DNS server only ever sees a domain name, never the page or the URL, so only filters
 * that block a *whole domain in every situation* can be used:
 *
 *   ||adserver.com^                 used   (block this domain everywhere)
 *   ||adserver.com^$third-party     skipped: DNS can't tell first from third party;
 *                                   using it would break visiting that site directly
 *   ||cdn.com/ads/banner.js         skipped: DNS can't see paths
 *   @@||cdn.adserver.com^           kept as an exception (allowed even if a parent is blocked)
 *   @@||cdn.adserver.com^|          the same (AdGuard writes exceptions this way)
 */
import { normalizeDomain, parseFilter } from '../../../tools/lib/abp-parser.mjs';
import { DomainSet } from '../../src/dns/blocklist.js';
import { NEVER_BLOCK } from '../../src/dns/special-names.js';

const WHOLE_DOMAIN = /^\|\|?([a-z0-9-]+(?:\.[a-z0-9-]+)+)\^\|?$/;

export function createCollector() {
  return {
    blocked: new Set(),
    exceptions: new Set(),
    counts: { domainFilters: 0, withOptions: 0, exceptions: 0 },
  };
}

/** Adds the usable filters of one list to the collector. */
export function collectDomains(text, collector) {
  for (const line of text.split(/\r?\n/)) {
    const filter = parseFilter(line);
    if (filter.kind !== 'network' || filter.isRegex) continue;
    const match = WHOLE_DOMAIN.exec(filter.pattern.toLowerCase());
    if (!match) continue;
    const domain = normalizeDomain(match[1]);
    if (!domain) continue;

    if (filter.exception) {
      // Only exceptions that apply everywhere ($document = "the whole site") count here.
      if (filter.options.every((o) => o.name === 'document')) {
        collector.exceptions.add(domain);
        collector.counts.exceptions++;
      }
    } else if (filter.options.every((o) => o.name === 'important')) {
      // $important only matters inside a browser extension; for DNS it is a plain block.
      collector.blocked.add(domain);
      collector.counts.domainFilters++;
    } else {
      collector.counts.withOptions++;
    }
  }
  return collector;
}

/**
 * Final clean-up:
 *  - never-block names are removed;
 *  - a subdomain is dropped when its parent is already blocked (it adds nothing);
 *  - exceptions are kept only if they actually un-block something.
 */
export function finalizeList(collector) {
  const neverBlock = new DomainSet(NEVER_BLOCK);
  const byDepth = [...collector.blocked]
    .filter((d) => !neverBlock.match(d))
    .sort((a, b) => a.split('.').length - b.split('.').length || a.localeCompare(b));

  const kept = new DomainSet();
  let redundant = 0;
  for (const domain of byDepth) {
    if (kept.match(domain)) redundant++;
    else kept.add(domain);
  }

  const blocked = [...kept.values()].sort();
  const exceptions = [...collector.exceptions].filter((d) => kept.match(d)).sort();
  return { blocked, exceptions, redundant };
}
