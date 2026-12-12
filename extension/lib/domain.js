/** Small helpers for working with URLs and host names. */

export function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** Only normal web pages can be filtered (not chrome://, the Web Store, file://, ...). */
export function canFilter(url) {
  return /^https?:\/\//.test(url ?? '') && !hostnameOf(url).endsWith('chromewebstore.google.com');
}

/** The "site" a user pauses: the host name without a leading "www.". */
export function siteOf(hostname) {
  return hostname.replace(/^www\./, '');
}

/** "a.b.example.com" -> ["a.b.example.com", "b.example.com", "example.com", "com"] */
export function domainSuffixes(hostname) {
  const parts = hostname.split('.');
  return parts.map((_, i) => parts.slice(i).join('.'));
}

/**
 * Turns what a user typed ("https://www.Example.com/page", "example.com") into a site
 * name, or returns null if it isn't a usable host name.
 */
export function parseSiteInput(text) {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const hostname = hostnameOf(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(hostname)) return null;
  return siteOf(hostname);
}
