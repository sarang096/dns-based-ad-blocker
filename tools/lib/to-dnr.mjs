/**
 * Converts parsed network filters into Chrome declarativeNetRequest (DNR) rules.
 *
 * In Manifest V3 an extension does not look at every request itself. Instead it
 * hands Chrome a list of rules like
 *
 *   { id: 1, priority: 1, action: { type: 'block' },
 *     condition: { urlFilter: '||ads.example.com^', domainType: 'thirdParty' } }
 *
 * and Chrome's network stack applies them. The pattern syntax of urlFilter
 * (||, |, ^, *) is the same as Adblock Plus, so most filters map over directly.
 * Filters that need features DNR doesn't have are skipped, with a reason, so the
 * build can report exactly what was left out.
 */

import { normalizeDomain, parseDomainList } from './abp-parser.mjs';

/**
 * Rule priorities. When several rules match one request, Chrome uses the highest
 * priority; on a tie, "allow" beats "block".
 */
export const PRIORITY = {
  block: 1,
  exception: 2, // @@ filters: un-block something a block rule would catch
  important: 3, // $important: block even if an exception matches
  userPause: 100, // set by the extension when the user pauses a site (see extension/lib/blocking.js)
};

const ALL_RESOURCE_TYPES = [
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other',
];

// Adblock Plus / uBlock option name -> DNR resource type.
const RESOURCE_TYPES = {
  script: 'script',
  image: 'image',
  stylesheet: 'stylesheet',
  css: 'stylesheet',
  object: 'object',
  'object-subrequest': 'object',
  xmlhttprequest: 'xmlhttprequest',
  xhr: 'xmlhttprequest',
  subdocument: 'sub_frame',
  frame: 'sub_frame',
  ping: 'ping',
  beacon: 'ping',
  websocket: 'websocket',
  font: 'font',
  media: 'media',
  other: 'other',
  document: 'main_frame',
  doc: 'main_frame',
};

const REQUEST_METHODS = new Set(['connect', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put', 'other']);

// "||example.com^" means "this domain and its subdomains" — the same thing as DNR's
// requestDomains. Rules using requestDomains can later be merged (see mergeRules).
const DOMAIN_ANCHOR_RE = /^\|\|([a-z0-9-]+(?:\.[a-z0-9-]+)+)\^$/;

/**
 * @returns {{ rules: object[], cosmeticExceptions: {type: string, domains: string[]}[] }
 *          | { skip: string }}
 * Rules come back without ids; ids are assigned after merging.
 */
export function convertNetworkFilter(filter) {
  if (filter.isRegex) return { skip: 'regular-expression filter' };

  const opts = readOptions(filter.options, filter.exception);
  if (opts.skip) return { skip: opts.skip };

  // $elemhide / $generichide only switch off element hiding; they are not network rules.
  if (opts.cosmeticExceptions.length) {
    const domains = opts.includeDomains.length ? opts.includeDomains : domainFromPattern(filter.pattern);
    if (!filter.exception || !domains) return { skip: 'element-hiding exception we cannot map to a domain' };
    return {
      rules: [],
      cosmeticExceptions: opts.cosmeticExceptions.map((type) => ({ type, domains })),
    };
  }

  const condition = {};

  // --- URL pattern -------------------------------------------------------------
  let pattern = filter.pattern;
  if (!opts.matchCase) pattern = pattern.toLowerCase();
  if (pattern.startsWith('||*')) pattern = pattern.slice(2); // DNR forbids "||*"; "*" means the same here
  if (pattern === '*') pattern = '';

  if (pattern !== '') {
    if (!/^[\x21-\x7e]+$/.test(pattern)) return { skip: 'non-ASCII or whitespace in pattern' };
    // "|" is only allowed as an anchor at the start ("|" or "||") or at the very end.
    const inner = pattern.replace(/^\|\|?/, '').replace(/\|$/, '');
    if (inner.includes('|') || inner === '') return { skip: 'misplaced "|" anchor' };

    const domainOnly = DOMAIN_ANCHOR_RE.exec(pattern);
    if (domainOnly) {
      condition.requestDomains = [domainOnly[1]];
    } else {
      condition.urlFilter = pattern;
      if (opts.matchCase) condition.isUrlFilterCaseSensitive = true;
    }
  }

  if (opts.domainType) condition.domainType = opts.domainType;
  if (opts.includeDomains.length) condition.initiatorDomains = opts.includeDomains;
  if (opts.excludeDomains.length) condition.excludedInitiatorDomains = opts.excludeDomains;
  if (opts.methods.length) condition.requestMethods = opts.methods;
  if (opts.excludedMethods.length) condition.excludedRequestMethods = opts.excludedMethods;

  // A filter with no pattern and no restrictions would block the entire web.
  const restricted = pattern !== '' || opts.includeDomains.length || opts.types.size;
  if (!restricted) return { skip: 'matches every request' };

  // --- Resource types -------------------------------------------------------------
  let types = opts.types.size ? [...opts.types] : null;
  if (types && opts.excludedTypes.size) types = types.filter((t) => !opts.excludedTypes.has(t));
  if (types && types.length === 0) return { skip: 'no resource types left' };

  const rules = [];

  if (filter.exception) {
    // @@...$document switches blocking off for a whole page: DNR's allowAllRequests.
    const frameTypes = types?.includes('main_frame') ? ['main_frame', 'sub_frame'] : [];
    const otherTypes = types?.filter((t) => t !== 'main_frame');
    if (frameTypes.length) {
      rules.push({
        priority: PRIORITY.exception,
        action: { type: 'allowAllRequests' },
        condition: { ...condition, resourceTypes: frameTypes },
      });
    }
    if (!types || otherTypes.length) {
      rules.push({
        priority: PRIORITY.exception,
        action: { type: 'allow' },
        condition: withTypes(condition, otherTypes, opts.excludedTypes),
      });
    }
  } else {
    rules.push({
      priority: opts.important ? PRIORITY.important : PRIORITY.block,
      action: { type: 'block' },
      condition: withTypes(condition, types, opts.excludedTypes),
    });
  }

  return { rules, cosmeticExceptions: [] };
}

function withTypes(condition, types, excludedTypes) {
  if (types) return { ...condition, resourceTypes: types };
  if (excludedTypes.size) return { ...condition, excludedResourceTypes: [...excludedTypes] };
  return { ...condition };
}

/** Interprets the $options of a filter. Unknown options => skip (safer than guessing). */
function readOptions(options, isException) {
  const o = {
    types: new Set(),
    excludedTypes: new Set(),
    includeDomains: [],
    excludeDomains: [],
    methods: [],
    excludedMethods: [],
    domainType: null,
    matchCase: false,
    important: false,
    cosmeticExceptions: [],
    skip: null,
  };
  let sawPopupOnly = false;
  let droppedType = false;

  for (const { name, negated, value } of options) {
    switch (name) {
      case 'third-party':
      case '3p':
        o.domainType = negated ? 'firstParty' : 'thirdParty';
        break;
      case 'first-party':
      case '1p':
        o.domainType = negated ? 'thirdParty' : 'firstParty';
        break;
      case 'domain':
      case 'from': {
        const parsed = parseDomainList(value ?? '', '|');
        if (parsed.problem) return { ...o, skip: `$domain: ${parsed.problem}` };
        o.includeDomains = parsed.includeDomains;
        o.excludeDomains = parsed.excludeDomains;
        break;
      }
      case 'match-case':
        o.matchCase = true;
        break;
      case 'important':
        if (isException) return { ...o, skip: '$important on an exception' };
        o.important = true;
        break;
      case 'all':
        ALL_RESOURCE_TYPES.forEach((t) => o.types.add(t));
        break;
      case 'method':
        for (const m of (value ?? '').toLowerCase().split('|')) {
          const neg = m.startsWith('~');
          const method = neg ? m.slice(1) : m;
          if (!REQUEST_METHODS.has(method)) return { ...o, skip: `unknown $method "${m}"` };
          (neg ? o.excludedMethods : o.methods).push(method);
        }
        break;
      case 'elemhide':
      case 'ehide':
        o.cosmeticExceptions.push('elemhide');
        break;
      case 'generichide':
      case 'ghide':
        o.cosmeticExceptions.push('generichide');
        break;
      case 'popup':
        // Pop-up windows can't be targeted by DNR. If the filter has other types we keep those.
        sawPopupOnly = true;
        break;
      case 'webrtc':
        droppedType = true;
        break;
      default: {
        const type = RESOURCE_TYPES[name];
        if (!type) return { ...o, skip: `unsupported option $${name}` };
        (negated ? o.excludedTypes : o.types).add(type);
      }
    }
  }

  if ((sawPopupOnly || droppedType) && o.types.size === 0 && o.excludedTypes.size === 0) {
    return { ...o, skip: sawPopupOnly ? 'pop-up filter ($popup)' : 'unsupported type ($webrtc)' };
  }
  return o;
}

/**
 * The site an element-hiding exception refers to:
 *   "||example.com^" / "||bing.com/search?" / "://localhost:"  ->  the host name.
 * Path-specific exceptions are widened to the whole site: that hides *less*, which is
 * the safe direction for an exception. Returns null when no host can be read.
 */
function domainFromPattern(pattern) {
  const m = /^(?:\|\||\|?(?:[a-z]+:)?\/\/)([a-z0-9.-]*[a-z0-9])(?:[/:^?]|$)/i.exec(pattern);
  const domain = m && normalizeDomain(m[1]);
  return domain ? [domain] : null;
}

/**
 * Merges rules that differ only in requestDomains into one rule with a list of domains.
 * EasyList has ~50,000 filters of the form ||domain^; after merging they become a
 * handful of rules, which keeps us far below Chrome's static rule limit.
 */
export function mergeRules(rules) {
  const merged = new Map();
  const result = [];
  for (const rule of rules) {
    const { requestDomains, ...rest } = rule.condition;
    if (!requestDomains) {
      result.push(rule);
      continue;
    }
    const key = JSON.stringify({ priority: rule.priority, action: rule.action, condition: sortKeys(rest) });
    let target = merged.get(key);
    if (!target) {
      target = { ...rule, condition: { ...rule.condition, requestDomains: [] } };
      merged.set(key, target);
      result.push(target);
    }
    target.condition.requestDomains.push(...requestDomains);
  }
  for (const rule of merged.values()) {
    rule.condition.requestDomains = [...new Set(rule.condition.requestDomains)].sort();
  }
  return result;
}

function sortKeys(object) {
  return Object.fromEntries(
    Object.entries(object)
      .map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** Gives every rule a unique positive integer id (required by Chrome). */
export function assignIds(rules) {
  return rules.map((rule, i) => ({ id: i + 1, ...rule }));
}
