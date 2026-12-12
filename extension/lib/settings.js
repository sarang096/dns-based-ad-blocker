/**
 * The one place where user settings are read and written.
 *
 * Settings are kept in chrome.storage.local, a small key-value store on the user's
 * computer (the extension's "database"). Everything else in the extension goes
 * through these functions.
 *
 * Phase 2 (backend): syncing settings with the server will be added here, so the
 * rest of the extension does not need to change.
 */
import { domainSuffixes } from './domain.js';

const DEFAULTS = {
  enabled: true, // blocking on/off everywhere
  pausedSites: [], // sites where the user switched blocking off, e.g. ["example.com"]
};

export async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...stored };
}

export async function setEnabled(enabled) {
  await chrome.storage.local.set({ enabled: Boolean(enabled) });
}

export async function setSitePaused(site, paused) {
  const { pausedSites } = await getSettings();
  const next = new Set(pausedSites);
  if (paused) next.add(site);
  else next.delete(site);
  await chrome.storage.local.set({ pausedSites: [...next].sort() });
}

/** True if this host or any parent domain is paused ("news.example.com" -> "example.com"). */
export function isSitePaused(settings, hostname) {
  return domainSuffixes(hostname).some((d) => settings.pausedSites.includes(d));
}
