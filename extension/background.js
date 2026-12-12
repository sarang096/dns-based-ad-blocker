/**
 * Background service worker: the extension's "backend" inside the browser.
 *
 * Chrome starts it when something happens (a request is blocked, the popup asks for
 * data, a page starts loading) and stops it again when it is idle. That is why event
 * listeners are registered at the top level and state is kept in chrome.storage.
 *
 *  - applies the user's settings (on/off, paused sites) to Chrome's blocking rules
 *  - counts blocked requests (badge number, popup, statistics)
 *  - injects site-specific hiding CSS when a page asks for it
 *  - answers messages from the popup and options page (the "frontend")
 */
import { getSettings, isSitePaused, setEnabled, setSitePaused } from './lib/settings.js';
import { applyBlockingState } from './lib/blocking.js';
import { selectorsForHost, syncGenericStylesheet, toCss } from './lib/cosmetic.js';
import * as stats from './lib/stats.js';
import { canFilter, hostnameOf, siteOf } from './lib/domain.js';

// ---------------------------------------------------------------------------
// Applying settings
// ---------------------------------------------------------------------------

let applyQueue = Promise.resolve();

/** Makes Chrome's state match the saved settings. Calls run one after another. */
function applyAll() {
  const run = async () => {
    const settings = await getSettings();
    await applyBlockingState(settings);
    await syncGenericStylesheet(settings);
    await chrome.action.setIcon({ path: iconPaths(settings.enabled) });
  };
  applyQueue = applyQueue.then(run, run);
  return applyQueue;
}

function iconPaths(enabled) {
  const name = enabled ? 'icon' : 'icon-off';
  return { 16: `/icons/${name}-16.png`, 32: `/icons/${name}-32.png` };
}

// Installed / updated / reloaded, and every browser start.
chrome.runtime.onInstalled.addListener(() => {
  chrome.action.setBadgeBackgroundColor({ color: '#c62828' });
  applyAll();
});
chrome.runtime.onStartup.addListener(applyAll);

// ---------------------------------------------------------------------------
// Counting blocked requests
// ---------------------------------------------------------------------------

chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    if (details.error === 'net::ERR_BLOCKED_BY_CLIENT') stats.recordBlocked(details.tabId, details.url);
  },
  { urls: ['<all_urls>'] },
);

// A new page is loading in a tab: start its counter from zero.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    stats.resetTab(details.tabId);
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
);

chrome.tabs.onRemoved.addListener((tabId) => stats.forgetTab(tabId));

// ---------------------------------------------------------------------------
// Messages from the content script, popup and options page
// ---------------------------------------------------------------------------

const handlers = {
  /** From content/hide-ads.js at the start of every page and frame. */
  async 'cosmetic:get'(_message, sender) {
    const tabId = sender.tab?.id;
    if (tabId === undefined) return { injected: 0 };
    const settings = await getSettings();
    if (!settings.enabled || isSitePaused(settings, hostnameOf(sender.tab.url))) return { injected: 0 };

    // Blank or srcdoc frames have no host of their own; they belong to their parent's origin.
    const host = hostnameOf(sender.url) || hostnameOf(sender.origin ?? '');
    const selectors = await selectorsForHost(host);
    if (selectors.length === 0) return { injected: 0 };

    const target = sender.documentId
      ? { tabId, documentIds: [sender.documentId] }
      : { tabId, frameIds: [sender.frameId] };
    await chrome.scripting.insertCSS({ target, css: toCss(selectors), origin: 'USER' });
    return { injected: selectors.length };
  },

  /** Everything the popup shows for the current tab. */
  async 'popup:get-state'({ tabId }) {
    const [settings, tab, tabStats, totals] = await Promise.all([
      getSettings(),
      chrome.tabs.get(tabId).catch(() => null),
      stats.getTabStats(tabId),
      stats.getTotals(),
    ]);
    const url = tab?.url ?? '';
    const host = hostnameOf(url);
    const topHosts = Object.entries(tabStats.hosts).sort((a, b) => b[1] - a[1]).slice(0, 5);
    return {
      enabled: settings.enabled,
      canFilter: canFilter(url),
      site: siteOf(host),
      paused: isSitePaused(settings, host),
      blockedOnPage: tabStats.count,
      topHosts,
      totalBlocked: totals.total,
    };
  },

  async 'options:get-state'() {
    const [settings, totals] = await Promise.all([getSettings(), stats.getTotals()]);
    return { settings, totals, today: stats.today() };
  },

  async 'settings:set-enabled'({ enabled }) {
    await setEnabled(enabled);
    await applyAll();
    return { ok: true };
  },

  async 'settings:set-site-paused'({ site, paused }) {
    if (typeof site !== 'string' || site === '') throw new Error('No site given');
    await setSitePaused(site, paused);
    await applyAll();
    return { ok: true };
  },
};

// Only the content script's own request is allowed from web pages. Everything that
// changes settings must come from the extension's own pages (popup / options).
const PAGE_ALLOWED = new Set(['cosmetic:get']);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler || sender.id !== chrome.runtime.id) return false;
  const fromExtensionPage = sender.url?.startsWith(chrome.runtime.getURL(''));
  if (!fromExtensionPage && !PAGE_ALLOWED.has(message.type)) return false;

  handler(message, sender).then(sendResponse, (error) => {
    console.error(`Message "${message.type}" failed:`, error);
    sendResponse({ error: error.message });
  });
  return true; // the answer is sent asynchronously
});
