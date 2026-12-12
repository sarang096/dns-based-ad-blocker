/**
 * Parser for Adblock Plus-style filter lists (EasyList, EasyPrivacy, our custom list).
 *
 * Each line of a list is one "filter". parseFilter() turns one line into a plain
 * object describing it. It only understands the *syntax*; deciding what Chrome can
 * actually do with a filter is the job of to-dnr.mjs and cosmetic-collector.mjs.
 *
 * Result shapes:
 *   { kind: 'comment' }
 *   { kind: 'cosmetic', exception, selector, includeDomains, excludeDomains }
 *   { kind: 'network', exception, pattern, isRegex, options: [{ name, negated, value }] }
 *   { kind: 'unsupported', reason }
 *
 * Examples:
 *   ||ads.example.com^$third-party     network: block ads.example.com when loaded by another site
 *   @@||example.com/ads.js             network exception: never block this file
 *   ##.ad-banner                       cosmetic: hide elements with class "ad-banner" everywhere
 *   news.com##.sponsored               cosmetic: hide ".sponsored" only on news.com
 *   news.com#@#.ad-banner              cosmetic exception: do NOT hide ".ad-banner" on news.com
 */

// Element-hiding filters look like  domains##selector  or  domains#@#selector.
// Variants such as #?# (procedural), #$# (snippets) and #%# (AdGuard scripts) are captured
// by group 3 so we can report them as unsupported.
const COSMETIC_RE = /^([^/|@"!]*?)#(@?)([?$%]{0,2})#(.*)$/;

// One option inside "$option1,option2=value".
const OPTION_RE = /^(~?)([a-z0-9_-]+)(?:=(.*))?$/i;

export function parseFilter(rawLine) {
  const line = rawLine.trim();

  if (line === '' || line.startsWith('!') || line.startsWith('[')) {
    return { kind: 'comment' };
  }

  // AdGuard HTML filtering ($$ / $@$) is not something an MV3 extension can do.
  if (line.includes('$$') || line.includes('$@$')) {
    return unsupported('HTML filtering ($$)');
  }

  const cosmetic = COSMETIC_RE.exec(line);
  if (cosmetic) return parseCosmetic(cosmetic);

  return parseNetwork(line);
}

function parseCosmetic([, domainText, at, extra, body]) {
  if (extra) return unsupported(`extended cosmetic filter (#${at}${extra}#)`);
  if (body === '') return unsupported('empty selector');
  if (body.startsWith('+js(')) return unsupported('scriptlet (+js)');
  if (body.startsWith('^')) return unsupported('HTML filtering (##^)');

  const { includeDomains, excludeDomains, problem } = parseDomainList(domainText, ',');
  if (problem) return unsupported(`cosmetic filter: ${problem}`);

  return {
    kind: 'cosmetic',
    exception: at === '@',
    selector: body.trim(),
    includeDomains,
    excludeDomains,
  };
}

function parseNetwork(line) {
  let text = line;
  let exception = false;
  if (text.startsWith('@@')) {
    exception = true;
    text = text.slice(2);
  }

  let pattern = text;
  let options = [];
  const optionsStart = findOptionsStart(text);
  if (optionsStart !== -1) {
    pattern = text.slice(0, optionsStart);
    options = parseOptions(text.slice(optionsStart + 1));
  }

  // A pattern that starts and ends with "/" is a regular expression (ABP rule).
  const isRegex = pattern.length > 2 && pattern.startsWith('/') && pattern.endsWith('/');

  if (!isRegex && pattern.includes('$')) {
    return unsupported('unparseable "$" in pattern');
  }

  return { kind: 'network', exception, pattern, isRegex, options };
}

/**
 * Finds the "$" that starts the options part. We take the first "$" after which
 * everything parses as a comma-separated option list. Scanning left to right copes
 * with regex filters such as /ads$/$script, where the first "$" belongs to the regex.
 */
function findOptionsStart(text) {
  for (let i = text.indexOf('$'); i !== -1; i = text.indexOf('$', i + 1)) {
    const rest = text.slice(i + 1);
    if (rest !== '' && rest.split(',').every((part) => OPTION_RE.test(part))) {
      return i;
    }
  }
  return -1;
}

function parseOptions(optionText) {
  return optionText.split(',').map((part) => {
    const [, tilde, name, value] = OPTION_RE.exec(part);
    return { name: name.toLowerCase(), negated: tilde === '~', value: value ?? null };
  });
}

/**
 * Parses "a.com,~b.a.com" (cosmetic) or "a.com|~b.a.com" ($domain= option).
 * Domains are lower-cased and converted to punycode, which is the form Chrome expects.
 *
 * Entries Chrome can't express (wildcards like "amazon.*") are dropped. `problem` is set
 * when dropping them would change the meaning in a risky way, and callers then skip
 * the whole filter:
 *   - a dropped "~exception" would make the filter apply on a site it must not touch;
 *   - if every positive domain was dropped, the filter would turn into a global one.
 */
export function parseDomainList(text, separator) {
  const includeDomains = [];
  const excludeDomains = [];
  let droppedInclude = false;
  for (let entry of text.split(separator)) {
    entry = entry.trim();
    if (entry === '' || entry === '*') continue;
    const negated = entry.startsWith('~');
    const domain = normalizeDomain(negated ? entry.slice(1) : entry);
    if (domain) {
      (negated ? excludeDomains : includeDomains).push(domain);
    } else if (negated) {
      return { includeDomains, excludeDomains, problem: 'unusable ~excluded domain' };
    } else {
      droppedInclude = true;
    }
  }
  if (droppedInclude && includeDomains.length === 0) {
    return { includeDomains, excludeDomains, problem: 'only wildcard domains (like site.*)' };
  }
  return { includeDomains, excludeDomains, problem: null };
}

/** Lower-case + punycode a domain; returns null for wildcards ("example.*") and junk. */
export function normalizeDomain(domain) {
  const cleaned = domain.trim().toLowerCase().replace(/\.$/, '');
  if (cleaned === '' || cleaned.includes('*') || cleaned.includes('/')) return null;
  let ascii;
  try {
    // The URL parser converts IDNs (e.g. "bücher.de") to punycode ("xn--bcher-kva.de").
    ascii = new URL(`http://${cleaned}/`).hostname;
  } catch {
    return null;
  }
  return /^[a-z0-9.-]+$/.test(ascii) ? ascii : null;
}

function unsupported(reason) {
  return { kind: 'unsupported', reason };
}
