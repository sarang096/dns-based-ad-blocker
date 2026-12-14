/**
 * Helps tell devices apart on the dashboard:
 *   - MAC address: from the laptop's ARP table (the list of devices it has talked to);
 *   - host name: many routers know each device's name (e.g. "Galaxy-S23") and answer a
 *     reverse lookup for its address.
 */
import { execFile } from 'node:child_process';
import { promises as dns } from 'node:dns';

export function lookupMac(ip) {
  const [command, args] = process.platform === 'win32' ? ['arp', ['-a', ip]] : ['ip', ['neigh', 'show', ip]];
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 3000, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null);
      const match = /([0-9a-f]{2}(?:[-:][0-9a-f]{2}){5})/i.exec(stdout);
      resolve(match ? match[1].toLowerCase().replaceAll('-', ':') : null);
    });
  });
}

export async function lookupHostname(ip, gateway) {
  if (!gateway) return null;
  const resolver = new dns.Resolver({ timeout: 1500, tries: 1 });
  resolver.setServers([gateway]);
  try {
    const [name] = await resolver.reverse(ip);
    return name ? name.replace(/\.(lan|local|home|localdomain)$/i, '') : null;
  } catch {
    return null;
  }
}

/** Phones usually use a random ("private") MAC address per Wi-Fi network. */
export function isRandomMac(mac) {
  return Boolean(mac) && /^.[26ae]/i.test(mac);
}
