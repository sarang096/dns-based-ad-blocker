# DNS blocker

Blocks ads and trackers for **any device** (phones, tablets, TVs, other laptops) by acting
as their DNS server. DNS is the step where a device turns a site name into an address
before it connects; if the blocker answers "nowhere" for an ad server's name, the ad never
loads.

It runs on one computer (the "host", for example your laptop) **only while you want it on**,
and you can stop it at any time. The router is never changed: only devices that you set up
by hand use it, so nobody else on the network is affected.

```
phone: "where is doubleclick.net?"  ->  blocker: "0.0.0.0"      (the ad never loads)
phone: "where is wikipedia.org?"    ->  blocker asks the internet, passes the answer on
```

Setting a device's DNS to the host is the choice: every device that uses the blocker gets
ads blocked. If a site breaks on one device, pause that device on the dashboard.

## Requirements

- Node.js 22 or newer (tested on 22.17) and `npm install` run in the project folder.
- The real demo (`npm run dns:demo`) needs **Windows** and permission to change DNS and
  firewall settings (it asks once). The safe test mode (`npm run dns:dev`) runs anywhere.
- Devices you want to protect must be on the **same Wi-Fi** as the host.

## Quick start

All commands run from the project folder (one level up from this one).

```
npm install
npm run fetch-lists     # download EasyList, EasyPrivacy and the AdGuard DNS filter
npm run dns:build       # build the DNS block list (about 214,000 domains)
```

### 1. Try it safely: dev mode

```
npm run dns:dev
```

Nothing on the computer is changed. The blocker answers on port 5300, and only this
computer can use it. Try it in another terminal with `dig` (macOS, Linux, or WSL):

```
dig -p 5300 @127.0.0.1 doubleclick.net +short      -> 0.0.0.0 (blocked)
dig -p 5300 @127.0.0.1 wikipedia.org +short        -> the real address
```

Windows' built-in `nslookup` did not reach port 5300 in our tests, so on Windows either
watch the questions arrive on the dashboard or go on to the real demo below, which uses
the normal port 53 where `nslookup doubleclick.net` works.

The dashboard opens at http://127.0.0.1:8053. Press **Ctrl+C** to stop.

### 2. The real demo

```
npm run dns:demo
```

1. It checks the network and starts the blocker on port 53.
2. Windows asks for permission **once**: the demo sets the host's own DNS to the blocker
   and opens port 53 in the firewall, for devices on the same network only.
3. The terminal and the dashboard show the address to give to other devices, for example
   `192.168.1.7`.
4. **Ctrl+C** (or **Stop** on the dashboard) puts everything back. Windows asks for
   permission once more. The dashboard and the terminal then list the devices that still
   need their DNS set back to Automatic.

If the demo was closed by force or the computer crashed, run `npm run dns:restore`. The demo
saved the old settings before changing them, so this puts them back exactly.

## Pointing a device at the blocker

Use the host's address shown on the dashboard. **Afterwards, set the device back to
Automatic**, or it has no internet once the blocker stops.

| Device | How |
|---|---|
| iPhone / iPad | Settings → Wi-Fi → ⓘ next to the network → Configure DNS → Manual → delete the old servers, add the host's address |
| Android | Wi-Fi → long-press the network → Modify → Advanced → IP settings: **Static** → DNS 1 = the host's address (keep the IP, gateway and prefix Android fills in). Also set Settings → Private DNS to **Off** or **Automatic** |
| Windows laptop | Settings → Network & internet → Wi-Fi → the network → DNS server assignment → Edit → Manual → IPv4 on → the host's address |
| Smart TV | Network settings → IP / Advanced settings → DNS → Manual → the host's address |

To see it working, use **news sites**. YouTube, Instagram and Netflix serve their ads from
the same servers as their content, so DNS can't block those.

## The dashboard

Open at http://127.0.0.1:8053 (only from the host itself; other devices on the Wi-Fi can't
open it).

- **Overview:** ads blocked today, questions per hour, the most blocked domains (with an
  **Allow** button), how often answers come from memory, answer times, upstream servers.
- **Devices:** every device that used the blocker, with today's counts. **Pause 10 min**
  (ads allowed for that device), **Log** (its recent questions, each with Allow / Block),
  **Rename**, **Forget**.
- **Domains:** your own rules (always allow / always block a domain and its subdomains),
  clear the DNS cache, delete the logs.

Changes take effect at once in the blocker. Devices and browsers remember old answers
for a little while, so reload the page on the device; allow up to a minute.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Port 53 is in use" | Turn off Windows **Mobile hotspot** (it uses port 53), then start again |
| A phone doesn't appear on the dashboard | Check its DNS is the host's address, and that it's on the same Wi-Fi (not a guest network: guest networks stop devices talking to each other). On Android, set Private DNS to Off/Automatic |
| A phone appears but ads still show | It may also use IPv6 DNS from the router: turn off IPv6 on that phone's Wi-Fi, or give it an IPv6 DNS by hand. Also reload the page, or wait a minute |
| A site or app breaks | Dashboard → Devices → **Log**: find the blocked name and click **Allow**, or **Pause 10 min** for that device |
| No internet on the host after a crash | `npm run dns:restore` (or `npm run dns:restore -- --reset` to set DNS to Automatic) |
| No internet on a phone after the demo | Set its DNS back to Automatic |

## How it works

```
                ┌──────────────────────── DNS process (the fast path) ─────────────────────────┐
 device ──UDP/TCP 53──► read question ─► local name? ─► device paused? ─► domain blocked? ─► answer
                │                                          │ no / not blocked                   │
                │                                          └─► cache ─► upstream DNS (racing)   │
                │  log queue ─► database thread (writes in batches) ─► SQLite                   │
                └──────────────────────────────────────▲───────────────────────────────────────┘
                                                       │ messages through the launcher
                Dashboard process (Express + plain HTML/JS) ─── reads / writes SQLite
```

Answering a question never waits for the disk or the database: the block list, devices,
rules and cache are all in memory. Blocked and cached answers take well under a
millisecond inside the blocker.

| Part | File | What it does |
|---|---|---|
| Launcher | `bin/demo.js` | Starts the DNS and dashboard processes, passes messages between them, changes and restores the host's settings |
| Windows settings | `src/launcher/windows.js` | Finds the network; sets/restores DNS and the firewall rule with PowerShell (admin via a UAC prompt) |
| DNS process | `src/dns/main.js`, `src/dns/service.js` | Puts the parts below together |
| Network | `src/dns/server.js` | Listens on UDP and TCP; one bad packet can never crash it |
| DNS messages | `src/dns/wire.js` | Reads and writes DNS messages (our own code, RFC 1035) |
| Decisions | `src/dns/resolver.js` | Local name → paused? → blocked? → cache → internet; also blocks trackers hidden behind an alias (CNAME) |
| Block list | `src/dns/blocklist.js` | ~214,000 domains in a hash set; checks a name and its parent domains |
| Cache | `src/dns/cache.js` | Keeps answers for their lifetime; serves recently expired answers at once while refreshing them; saved on stop, loaded on start |
| Upstreams | `src/dns/upstream.js` | Asks 1.1.1.1 and 8.8.8.8 at once, uses the first answer, prefers the faster one |
| Devices | `src/dns/devices.js` | Which device is asking (by IP address), and whether it is paused |
| Database | `src/db/database.js`, `src/db/writer-thread.js` | SQLite: devices, rules, query log (kept 7 days), hourly totals |
| Device names | `src/db/identify.js` | MAC address from the host's ARP table; name from the router |
| Dashboard | `src/web/app.js`, `src/web/public/` | API and pages |
| Block list build | `tools/build-blocklist.mjs` | Turns the filter lists into `data/blocklist.json` |

**Which filters can DNS use?** A DNS server only sees a name, never the page or the URL.
So only filters that block a *whole domain* in every situation (`||adserver.com^`) can
be used. EasyList filters like `||doubleclick.net^$third-party` only make sense inside a
browser, so the AdGuard DNS filter is added: it is made from the same kind of lists, but
written for DNS blocking.

**Safety.** It only answers devices on the home network (private addresses), so it can't
be misused from the internet. Never-blocked names include the "am I online?" checks of
Android, Windows and Apple, so devices never show "No internet". Local names
(`printer.local`) are answered on the host and never sent out. The dashboard only
listens on 127.0.0.1 and refuses requests that come from other websites.

**Privacy.** The query log holds the names each device asked for, so whoever runs the
blocker can see which sites those devices look up. Tell people before you point their
devices at it. Logs are deleted after 7 days; the dashboard can delete them at any time, and the
Stop dialog can delete them when the demo ends (`--clear-logs-on-stop` does the same from
the terminal).

## Tests

```
npm test
```

Runs the extension's tests and the DNS blocker's (`tests/`):

- unit tests for the block list builder;
- the DNS service end to end, against a pretend upstream server and pretend devices
  (127.0.0.1 normal, 127.0.0.2 paused, 127.0.0.3 never seen): blocking, cache,
  serve-stale, a dead upstream, aliases of trackers, big answers over TCP, pausing, rules,
  logging, 4,500 random and broken packets;
- the dashboard API, including its security checks;
- the whole program in dev mode: launcher, DNS and dashboard processes, Stop.

## Limitations

- Ads served from the same domain as the content (YouTube, Instagram, Netflix) can't be
  blocked by DNS.
- Devices that ignore the DNS setting (some smart TVs and Chromecasts use 8.8.8.8 directly)
  or use encrypted DNS (Android Private DNS, a custom "secure DNS" provider in Chrome) skip
  the blocker.
- Devices are told apart by IP address. A phone that gets a new address in the next demo
  usually comes back as the same device (matched by MAC address), unless it uses a new
  random MAC.
- The host must stay on and on the same Wi-Fi while the blocker runs (the demo keeps a
  Windows host awake automatically).
- `npm run dns:demo` is for Windows. `npm run dns:dev` works on any system.
- Lookups to the upstream servers (1.1.1.1, 8.8.8.8) are plain, unencrypted DNS.
  Encrypted DNS (DNS-over-HTTPS) is not built.
