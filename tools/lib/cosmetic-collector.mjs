/**
 * Collects element-hiding ("cosmetic") filters and turns them into:
 *
 *   generic.css    selectors hidden on every website. Loaded into every page by Chrome
 *                  as a stylesheet, so it costs no JavaScript at runtime.
 *   specific.json  per-site selectors plus exceptions. The extension looks up the
 *                  current site in this table and injects only what applies there.
 *
 * Why the split? Blocking a request stops an ad from downloading, but the empty box
 * that held it often stays on the page. Hiding those boxes needs CSS selectors, and
 * many of them only make sense on one site ("news.com##.sponsored").
 */

// Selector features from uBlock/AdGuard ("procedural" filters) that are not real CSS.
// A stylesheet containing them would be rejected by the browser.
const NON_CSS_MARKERS = [
  ':-abp-', ':has-text(', ':contains(', ':xpath(', ':style(', ':remove(', ':upward(',
  ':matches-css', ':min-text-length(', ':watch-attr(', ':matches-path(', ':others(',
  ':if(', ':if-not(', ':nth-ancestor(', ':matches-attr(', ':matches-prop(',
  ':remove-attr(', ':remove-class(', ':shadow(', ':matches-media(',
];

/** How many selectors go into one CSS rule. If one selector is invalid the browser
 *  drops the whole rule, so smaller groups limit the damage. */
const SELECTORS_PER_CSS_RULE = 20;

export function isPlainCssSelector(selector) {
  if (/[{}\n\r]|\/\*/.test(selector)) return false;
  if (NON_CSS_MARKERS.some((marker) => selector.includes(marker))) return false;
  return !hasNestedHas(selector);
}

/**
 * CSS does not allow :has() inside another :has() (the browser rejects the selector).
 * Some EasyList filters do it, so we detect it by tracking which brackets belong to :has(.
 */
export function hasNestedHas(selector) {
  const stack = []; // one entry per open "(": true if it belongs to :has(
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '\\') {
      i++; // skip escaped character
    } else if (ch === '"' || ch === "'") {
      const end = selector.indexOf(ch, i + 1);
      if (end === -1) return false;
      i = end; // skip quoted strings like [href*="(x)"]
    } else if (ch === '(') {
      const isHas = selector.endsWith(':has', i);
      if (isHas && stack.includes(true)) return true;
      stack.push(isHas);
    } else if (ch === ')') {
      stack.pop();
    }
  }
  return false;
}

export class CosmeticCollector {
  #ids = new Map(); // selector -> numeric id
  #selectors = []; // id -> selector
  #generic = new Set(); // ids hidden on every site
  #hide = new Map(); // domain -> Set(ids) to hide there
  #unhide = new Map(); // domain -> Set(ids) NOT to hide there (#@# exceptions)
  #unhideEverywhere = new Set(); // ids switched off globally (#@# without domains)
  #noCosmetic = new Set(); // domains with $elemhide: no element hiding at all
  #noGeneric = new Set(); // domains with $generichide: only site-specific hiding

  /** @returns {string|null} a skip reason, or null if the filter was accepted */
  addFilter(filter) {
    if (!isPlainCssSelector(filter.selector)) return 'non-CSS (procedural) selector';
    const id = this.#idFor(filter.selector);
    const { includeDomains, excludeDomains } = filter;

    if (filter.exception) {
      if (includeDomains.length === 0 && excludeDomains.length === 0) {
        this.#unhideEverywhere.add(id);
        return null;
      }
      if (includeDomains.length === 0) return 'exception with only ~negated domains';
      includeDomains.forEach((d) => addTo(this.#unhide, d, id));
      return null;
    }

    if (includeDomains.length === 0) {
      // Generic, possibly with "~site" exceptions ("~example.com##.ad").
      this.#generic.add(id);
    } else {
      includeDomains.forEach((d) => addTo(this.#hide, d, id));
    }
    excludeDomains.forEach((d) => addTo(this.#unhide, d, id));
    return null;
  }

  /** From network exception filters such as  @@||example.com^$generichide  */
  addCosmeticException({ type, domains }) {
    const target = type === 'elemhide' ? this.#noCosmetic : this.#noGeneric;
    domains.forEach((d) => target.add(d));
  }

  build() {
    const unhiddenSomewhere = new Set();
    for (const ids of this.#unhide.values()) ids.forEach((id) => unhiddenSomewhere.add(id));

    const isLive = (id) => !this.#unhideEverywhere.has(id);
    const genericIds = [...this.#generic].filter(isLive);

    // A generic selector that some site un-hides cannot go in the static stylesheet
    // (a stylesheet can't say "everywhere except example.com"), so the extension
    // injects those per page instead.
    const staticGeneric = genericIds.filter((id) => !unhiddenSomewhere.has(id));
    const dynamicGeneric = genericIds.filter((id) => unhiddenSomewhere.has(id));

    // Re-number only the selectors that specific.json needs, to keep the file small.
    const used = new Map();
    const selectors = [];
    const ref = (id) => {
      if (!used.has(id)) {
        used.set(id, selectors.length);
        selectors.push(this.#selectors[id]);
      }
      return used.get(id);
    };
    const tableOf = (map) =>
      Object.fromEntries(
        [...map.entries()]
          .map(([domain, ids]) => [domain, [...ids].filter(isLive).map(ref)])
          .filter(([, ids]) => ids.length > 0)
          .sort(([a], [b]) => a.localeCompare(b)),
      );

    const specific = {
      genericDynamic: dynamicGeneric.map(ref),
      hide: tableOf(this.#hide),
      unhide: tableOf(this.#unhide),
      noCosmetic: [...this.#noCosmetic].sort(),
      noGeneric: [...this.#noGeneric].sort(),
    };
    specific.selectors = selectors;

    return {
      genericCss: toCss(staticGeneric.map((id) => this.#selectors[id])),
      specific,
      stats: {
        genericStatic: staticGeneric.length,
        genericDynamic: dynamicGeneric.length,
        siteSpecificDomains: Object.keys(specific.hide).length,
        noCosmeticDomains: specific.noCosmetic.length,
        noGenericDomains: specific.noGeneric.length,
      },
    };
  }

  #idFor(selector) {
    let id = this.#ids.get(selector);
    if (id === undefined) {
      id = this.#selectors.length;
      this.#selectors.push(selector);
      this.#ids.set(selector, id);
    }
    return id;
  }
}

/** Builds "a, b, c { display: none !important; }" in groups. Shared with the extension's
 *  runtime code (extension/lib/cosmetic.js has the same logic for per-site CSS). */
export function toCss(selectors) {
  const out = [];
  for (let i = 0; i < selectors.length; i += SELECTORS_PER_CSS_RULE) {
    const group = selectors.slice(i, i + SELECTORS_PER_CSS_RULE);
    out.push(`${group.join(',\n')} { display: none !important; }`);
  }
  return out.join('\n');
}

function addTo(map, key, value) {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(value);
}
