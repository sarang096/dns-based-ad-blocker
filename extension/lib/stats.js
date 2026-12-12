/**
 * Counts blocked requests.
 *
 * When one of our rules blocks a request, the request fails with the error
 * "net::ERR_BLOCKED_BY_CLIENT". background.js listens for that through the webRequest
 * API (observe-only in Manifest V3) and calls recordBlocked().
 *
 * Storage:
 *   per tab   -> chrome.storage.session (memory only, cleared when the browser closes)
 *   totals    -> chrome.storage.local   (kept on disk)
 * The background service worker can be shut down by Chrome at any time, so state is
 * written to storage (batched every half second) instead of living only in variables.
 */
import { hostnameOf } from './domain.js';

const TABS_KEY = 'tabStats'; // { [tabId]: { count, hosts: { [host]: count } } }
const TOTALS_KEY = 'totals'; // { total, byDay: { 'YYYY-MM-DD': count } }
const DAYS_KEPT = 60;
const FLUSH_DELAY_MS = 500;

let tabs = {};
let totals = { total: 0, byDay: {} };
const ready = load();
const dirtyTabs = new Set();
let flushTimer = null;

async function load() {
  const [session, local] = await Promise.all([
    chrome.storage.session.get(TABS_KEY),
    chrome.storage.local.get(TOTALS_KEY),
  ]);
  tabs = session[TABS_KEY] ?? {};
  totals = local[TOTALS_KEY] ?? totals;
}

export async function recordBlocked(tabId, url) {
  await ready;
  totals.total += 1;
  const day = today();
  totals.byDay[day] = (totals.byDay[day] ?? 0) + 1;

  if (tabId >= 0) {
    const tab = (tabs[tabId] ??= { count: 0, hosts: {} });
    tab.count += 1;
    const host = hostnameOf(url);
    if (host) tab.hosts[host] = (tab.hosts[host] ?? 0) + 1;
    dirtyTabs.add(tabId);
  }
  scheduleFlush();
}

/** A new page started loading in the tab: its counter starts again from zero. */
export async function resetTab(tabId) {
  if (tabId < 0) return;
  await ready;
  if (!(tabId in tabs)) return;
  delete tabs[tabId];
  dirtyTabs.add(tabId);
  scheduleFlush();
}

export async function forgetTab(tabId) {
  await ready;
  delete tabs[tabId];
  dirtyTabs.delete(tabId);
  scheduleFlush();
}

export async function getTabStats(tabId) {
  await ready;
  return tabs[tabId] ?? { count: 0, hosts: {} };
}

export async function getTotals() {
  await ready;
  return totals;
}

function scheduleFlush() {
  flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS);
}

async function flush() {
  flushTimer = null;
  pruneOldDays();
  const changedTabs = [...dirtyTabs];
  dirtyTabs.clear();
  await Promise.all([
    chrome.storage.session.set({ [TABS_KEY]: tabs }),
    chrome.storage.local.set({ [TOTALS_KEY]: totals }),
    ...changedTabs.map((tabId) => updateBadge(tabId, tabs[tabId]?.count ?? 0)),
  ]);
}

/** The number shown on the toolbar icon. */
async function updateBadge(tabId, count) {
  const text = count === 0 ? '' : count > 999 ? '999+' : String(count);
  try {
    await chrome.action.setBadgeText({ tabId, text });
  } catch {
    // The tab was closed in the meantime; nothing to update.
  }
}

function pruneOldDays() {
  const days = Object.keys(totals.byDay).sort();
  for (const day of days.slice(0, Math.max(0, days.length - DAYS_KEPT))) delete totals.byDay[day];
}

/** Local date as YYYY-MM-DD. */
export function today() {
  return new Date().toLocaleDateString('en-CA');
}
