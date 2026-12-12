/**
 * Element hiding ("cosmetic filtering"): hides the boxes that ads leave behind.
 *
 * Two parts:
 *  1. cosmetic/generic.css (selectors for every site) is registered as a content-script
 *     stylesheet. Chrome adds it to every page itself, before the page is drawn.
 *  2. Site-specific selectors come from cosmetic/specific.json. When a page starts
 *     loading, content/hide-ads.js asks the background for them and the background
 *     injects them with chrome.scripting.insertCSS.
 */
import { domainSuffixes } from './domain.js';

const GENERIC_SCRIPT_ID = 'generic-hiding';
const SELECTORS_PER_CSS_RULE = 20; // same grouping as tools/lib/cosmetic-collector.mjs

let dataPromise = null;

/** Loads specific.json once per service-worker lifetime. */
function loadData() {
  dataPromise ??= fetch(chrome.runtime.getURL('cosmetic/specific.json'))
    .then((response) => response.json())
    .then((raw) => ({
      selectors: raw.selectors,
      genericDynamic: raw.genericDynamic,
      hide: new Map(Object.entries(raw.hide)),
      unhide: new Map(Object.entries(raw.unhide)),
      noCosmetic: new Set(raw.noCosmetic),
      noGeneric: new Set(raw.noGeneric),
    }));
  return dataPromise;
}

/** The selectors to hide on a page from `hostname` (excluding generic.css). */
export async function selectorsForHost(hostname) {
  if (!hostname) return [];
  const data = await loadData();
  const suffixes = domainSuffixes(hostname);
  if (suffixes.some((d) => data.noCosmetic.has(d))) return [];

  const ids = new Set();
  if (!suffixes.some((d) => data.noGeneric.has(d))) data.genericDynamic.forEach((id) => ids.add(id));
  for (const d of suffixes) data.hide.get(d)?.forEach((id) => ids.add(id));
  for (const d of suffixes) data.unhide.get(d)?.forEach((id) => ids.delete(id));
  return [...ids].map((id) => data.selectors[id]);
}

export function toCss(selectors) {
  const rules = [];
  for (let i = 0; i < selectors.length; i += SELECTORS_PER_CSS_RULE) {
    rules.push(`${selectors.slice(i, i + SELECTORS_PER_CSS_RULE).join(',\n')} { display: none !important; }`);
  }
  return rules.join('\n');
}

/**
 * (Re)registers generic.css for all sites except paused ones and sites whose filter
 * lists say generic hiding breaks them ($generichide / $elemhide exceptions).
 */
export async function syncGenericStylesheet(settings) {
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [GENERIC_SCRIPT_ID] });
  if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: [GENERIC_SCRIPT_ID] });
  if (!settings.enabled) return;

  const data = await loadData();
  const excluded = [...new Set([...settings.pausedSites, ...data.noGeneric, ...data.noCosmetic])]
    .map(matchPatternFor)
    .filter(Boolean);

  await chrome.scripting.registerContentScripts([{
    id: GENERIC_SCRIPT_ID,
    css: ['cosmetic/generic.css'],
    matches: ['http://*/*', 'https://*/*'],
    ...(excluded.length ? { excludeMatches: excluded } : {}),
    allFrames: true,
    matchOriginAsFallback: true,
    runAt: 'document_start',
    persistAcrossSessions: true,
  }]);
}

/** "example.com" -> "*://*.example.com/*" (covers the domain and all subdomains). */
function matchPatternFor(domain) {
  if (/^\d+(\.\d+){3}$/.test(domain) || !domain.includes('.')) return `*://${domain}/*`; // IP / localhost
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return null;
  return `*://*.${domain}/*`;
}
