/**
 * Names that get special treatment, whatever the block lists say.
 */

/**
 * Never blocked. Phones and computers check these addresses to decide whether they are
 * "online"; blocking them makes the device show "No internet" even though it works.
 */
export const NEVER_BLOCK = [
  'connectivitycheck.gstatic.com',
  'connectivitycheck.android.com',
  'clients1.google.com',
  'clients3.google.com',
  'www.msftconnecttest.com',
  'ipv6.msftconnecttest.com',
  'www.msftncsi.com',
  'dns.msftncsi.com',
  'captive.apple.com',
  'detectportal.firefox.com',
  'nmcheck.gnome.org',
  'connectivity-check.ubuntu.com',
];

/**
 * Unless the device is paused, these names get "no such domain". That is the documented way
 * for a network to switch off features that would otherwise go around our DNS:
 *   use-application-dns.net                -> Firefox's automatic encrypted DNS
 *   mask.icloud.com, mask-h2.icloud.com    -> iCloud Private Relay
 */
export const BYPASS_CANARIES = new Set(['use-application-dns.net', 'mask.icloud.com', 'mask-h2.icloud.com']);

const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.home.arpa', '.internal', '.localhost', '.localdomain'];

/**
 * Names that only mean something inside the home network ("printer.local", "router.lan",
 * reverse lookups of 192.168.x.x). Asking the internet about them is useless and leaks
 * information, so we answer them ourselves.
 */
export function isLocalName(name) {
  if (name === '' || name === 'localhost' || !name.includes('.')) return true;
  if (LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  if (name.endsWith('.in-addr.arpa')) return isPrivateReverseV4(name);
  if (name.endsWith('.ip6.arpa')) return isPrivateReverseV6(name);
  return false;
}

/** "7.1.168.192.in-addr.arpa" -> is 192.168.1.7 private? (also partial names like "168.192.in-addr.arpa") */
function isPrivateReverseV4(name) {
  const octets = name.slice(0, -'.in-addr.arpa'.length).split('.').reverse().map(Number);
  const [a, b] = octets;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 192 && (b === 168 || b === undefined)) return true;
  if (a === 169 && (b === 254 || b === undefined)) return true;
  if (a === 172 && (b === undefined || (b >= 16 && b <= 31))) return true;
  return false;
}

/** Reverse IPv6 names are nibbles in reverse order: check for fc00::/7, fe80::/10 and ::1. */
function isPrivateReverseV6(name) {
  const hex = name.slice(0, -'.ip6.arpa'.length).split('.').reverse().join('');
  if (hex.length === 32 && /^0{31}1$/.test(hex)) return true; // ::1
  return /^f[cd]/.test(hex) || /^fe[89ab]/.test(hex) || hex === 'f';
}
