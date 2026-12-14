/**
 * Which device is asking, and is it paused? Kept in memory for speed; loaded from the
 * database at start and again whenever the dashboard changes something.
 *
 * Every device that asks gets ads blocked. In Way 1 a device only reaches the blocker if
 * someone set its DNS to this laptop by hand, and that is the opt-in, so there is no
 * per-device on/off switch. A device can be paused for a while from the dashboard (when
 * a site breaks on it).
 */
import { cleanAddress } from '../shared/network.js';

/** All of this laptop's own addresses count as one device, stored under this address. */
export const SELF_ADDRESS = '127.0.0.1';

export class DeviceRegistry {
  #byIp = new Map();

  constructor({ selfAddresses = [], onNewDevice = () => {} } = {}) {
    this.selfAddresses = new Set(['::1', ...selfAddresses]);
    this.onNewDevice = onNewDevice;
  }

  canonicalIp(address) {
    const ip = cleanAddress(address);
    return this.selfAddresses.has(ip) ? SELF_ADDRESS : ip;
  }

  /** Replaces the list with rows from the database. */
  load(rows) {
    this.#byIp = new Map(rows.map((r) => [r.ip, { ip: r.ip, pausedUntil: Number(r.paused_until ?? 0) }]));
  }

  /** Finds the device for an address. A device asking for the first time is added (and blocked). */
  lookup(address) {
    const ip = this.canonicalIp(address);
    let device = this.#byIp.get(ip);
    if (!device) {
      device = { ip, pausedUntil: 0 };
      this.#byIp.set(ip, device);
      this.onNewDevice(ip);
    }
    return device;
  }

  /** True unless the device is paused right now. */
  isBlocking(device, now) {
    return !(device.pausedUntil > now);
  }

  get size() {
    return this.#byIp.size;
  }
}
