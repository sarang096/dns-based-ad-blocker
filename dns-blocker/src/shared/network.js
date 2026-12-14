import net from 'node:net';

/** Removes the IPv4-in-IPv6 prefix and an IPv6 zone ("fe80::1%15"). */
export function cleanAddress(address) {
  return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '').split('%')[0];
}

/**
 * True for addresses that can only belong to the home network (or this laptop).
 * We only ever answer these, so the blocker can't be abused from the internet
 * ("open resolver" attacks).
 */
export function isPrivateAddress(address) {
  const ip = cleanAddress(address);
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  return false;
}
