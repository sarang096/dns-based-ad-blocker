/**
 * The filter lists the extension is built from. Each list becomes its own Chrome
 * ruleset (extension/rules/<id>.json), so the extension can switch them separately.
 * If you add a list here, also add its ruleset to extension/manifest.json.
 */
export const LISTS = [
  {
    id: 'ads',
    name: 'EasyList',
    file: 'filters/raw/easylist.txt',
    url: 'https://easylist.to/easylist/easylist.txt',
    homepage: 'https://easylist.to/',
    looksLike: /^\[Adblock Plus/,
  },
  {
    id: 'trackers',
    name: 'EasyPrivacy',
    file: 'filters/raw/easyprivacy.txt',
    url: 'https://easylist.to/easylist/easyprivacy.txt',
    homepage: 'https://easylist.to/',
    looksLike: /^\[Adblock Plus/,
  },
  {
    id: 'custom',
    name: 'Project custom list',
    file: 'filters/custom.txt',
    url: null, // maintained by hand in this repository
    homepage: null,
  },
];

/**
 * Lists used only by the DNS blocker (dns-blocker/tools/build-blocklist.mjs).
 *
 * EasyList and EasyPrivacy are written for browser extensions: the best-known ad domains
 * there come with conditions such as $third-party or $script, which a DNS server can't
 * check, so they can't be used. The AdGuard DNS filter is made from the same kind of lists
 * but rewritten for DNS blocking, so it covers them (doubleclick.net, google-analytics.com).
 */
export const DNS_LISTS = [
  {
    id: 'adguard-dns',
    name: 'AdGuard DNS filter',
    file: 'filters/raw/adguard-dns.txt',
    url: 'https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt',
    homepage: 'https://github.com/AdguardTeam/AdGuardSDNSFilter',
    looksLike: /^! Title: AdGuard DNS filter\s*$/m,
  },
];
