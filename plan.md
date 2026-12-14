# Plan: DNS blocker for the devices I point at it

Status: **built and tested in dev mode** (13 Dec 2026). The real demo (`npm run dns:demo`) is still to be tried on the home Wi-Fi. Differences from the original plan are listed in section 11.

## 1. Goal

A DNS ad blocker that runs on my laptop **when I want to show it**, and that I can stop at
any time. Only devices I deliberately point at it are affected. The router is never
changed, so Dad's laptop and everyone else in the house are untouched.

How ("Way 1"): I set a device's DNS server by hand to my laptop's address. **Setting it is
the choice:** every device that uses the blocker gets ads blocked, and a device nobody
pointed at it (Dad's laptop) never even talks to it. So there is no "protected" switch per
device; the dashboard only offers **Pause for 10 minutes** for a device whose site breaks.

```
ad/tracker domain  ->  answer "0.0.0.0"  (the ad never loads)
everything else    ->  ask the real DNS, pass the answer back unchanged
```

**The demo:** a friend points their phone at my laptop, the phone appears on the dashboard,
they reload a news site and the ads are gone. Pause the phone on the dashboard, reload, and
the ads are back.

This is added next to the Chrome extension, in a new `dns-blocker/` folder. The two cover
different things: the DNS blocker works for any device (phones, TV, apps); the extension
also hides the leftover ad boxes inside Chrome.

**Later (optional):** "Way 2", running it permanently at home with the router pointing all
devices at it. Section 9 explains what that would need.

---

## 2. How devices are pointed at the blocker

The dashboard shows the address to use, e.g. `192.168.1.23` (my laptop's address on the
Wi-Fi). After the demo, set each device back to **Automatic**.

| Device | How |
|---|---|
| **My laptop** (where the blocker runs) | Done by the demo command: it sets the laptop's DNS to itself on start and back to automatic on stop (needs admin). |
| **iPhone / iPad** | Settings → Wi-Fi → ⓘ next to the network → Configure DNS → Manual → remove the old entries, add the laptop's address. |
| **Android** | Wi-Fi → network → Edit → Advanced → IP settings: **Static** → DNS 1 = laptop's address (keep the IP, gateway and prefix that Android pre-fills). Fiddly, so do this one carefully. |
| **Another Windows laptop** | Settings → Network & internet → Wi-Fi → network → DNS server assignment → Edit → Manual → IPv4 on → laptop's address. |
| **Smart TV** | Network settings → Advanced / IP settings → DNS → Manual → laptop's address (most TVs allow this). |

---

## 3. Decisions

1. **Machine:** my laptop. Fine for Way 1, because stopping it only affects devices I
   pointed at it myself.
2. **Upstream DNS** (where the blocker forwards questions): ISP DNS, Cloudflare `1.1.1.1`
   or Google `8.8.8.8`. Decide by measuring which is fastest from home (Stage 6 script).
   Default until then: race `1.1.1.1` and `8.8.8.8`. First measurement from home: 1.1.1.1
   about 10–12 ms, 8.8.8.8 about 35–40 ms; the blocker prefers the faster one automatically.

---

## 4. Architecture

```
                ┌───────────────────── DNS process (the fast path) ─────────────────────┐
 device ──UDP/TCP port 53──► read question ─► device paused?    ─► domain blocked? ─► answer
                │                               (in memory)          (in memory)        │
                │                                   │ no / not blocked                  │
                │                                   └─► cache ─► upstream DNS (racing)  │
                │                                                                       │
                │  log queue ─► log writer (separate thread, batches every 1–2 s) ─► SQLite
                └───────────────────────────────▲───────────────────────────────────────┘
                                                │ "reload settings" (localhost only)
                Web process: dashboard + API ───┴──── reads / writes SQLite
```

**Why two processes?** The dashboard runs database queries (stats, logs). Node's SQLite
calls are synchronous: in the same process they would make every DNS answer wait.
Separate processes mean DNS never waits for the dashboard, and if the dashboard crashes,
DNS keeps working. One command starts and stops both.

**Rule for the fast path:** answering a question never touches the disk or database.
Everything it needs (block list, devices, cache) is in memory.

Tech: Node.js (same language as the extension), our own code to read and write DNS
messages (`src/dns/wire.js`), Node's built-in UDP/TCP sockets, built-in `node:sqlite`,
Express for the dashboard API, plain HTML/CSS/JS for the dashboard pages.

---

## 5. How we avoid delay

**Where delay comes from.** Loading one site makes the device look up 20–80 names. Today:
device → router → ISP DNS. With the blocker: device → laptop → cache or upstream.
- On my own laptop the blocker is on the same machine: practically zero extra time.
- For a phone, the question travels over Wi-Fi to my laptop: about 2–5 ms extra.

Everything else must be no slower than today. In practice pages should get **faster**:
blocked ad and tracker names are answered instantly, and their downloads never happen.

### Targets (measured in Stage 6)

| Measurement | Target |
|---|---|
| Time inside the blocker for a blocked or cached answer | < 1 ms |
| Blocked or cached answer, round trip from a phone over Wi-Fi | < 5 ms (95th percentile) |
| Answer that needs the upstream | upstream time + < 2 ms |
| 99th percentile, cached answers, at 200 questions per second | < 10 ms |
| Page load time with blocker vs normal DNS | same or faster (10 sites × 5 runs, median) |
| Cache hit rate after warm-up | > 80 % |
| Memory / CPU when idle | < 150 MB / < 1 % |
| Time from "start" to answering | < 3 s |

### Techniques

| # | Possible cause of delay | What we do |
|---|---|---|
| 1 | Searching ~90,000 blocked domains | In-memory hash set. Check the name and its parents (`a.ads.example.com` → `ads.example.com` → `example.com`): about 5 lookups, microseconds. Never a database lookup. |
| 2 | Checking whether a device is paused | In-memory map of IP → device. Reloaded only when I change something on the dashboard. |
| 3 | Asking the upstream every time | Cache every answer for its **TTL** (the "valid for N seconds" value that comes with it). |
| 4 | Cache entry just expired | **Serve-stale** (RFC 8767): answer at once from the expired entry (with a 30 s TTL) and refresh it in the background. **Prefetch**: refresh popular entries shortly before they expire. |
| 5 | Several devices ask the same new name at once | **Coalescing**: one upstream question; all of them get its answer. |
| 6 | Upstream slow or down | Ask two upstreams at once and use the first answer ("racing"). Track each one's speed and prefer the fastest. Give up on one after 1 s. Never leave a device hanging: after 2 s answer from stale cache or with SERVFAIL. |
| 7 | Writing the query log | Answer first, log afterwards. Logs go into a queue; a separate thread writes them to SQLite in one batch every 1–2 s (WAL mode). |
| 8 | Dashboard statistics | Separate process (section 4). Counts are kept in memory and saved as per-hour totals, so the dashboard reads small tables. |
| 9 | Names that don't exist being asked again and again | **Negative caching**: also cache "no such domain" answers. |
| 10 | How blocked answers look | `0.0.0.0` (IPv4) / `::` (IPv6), and an empty answer for other record types. Not "no such domain" (NXDOMAIN): some systems then retry with local suffixes (`ads.example.com.lan`), which causes extra lookups. |
| 11 | Browsers' extra `HTTPS` record lookups (type 65) | Answered like everything else (forwarded, or empty when blocked) so browsers never wait for them. |
| 12 | Large answers | Over UDP they get cut short and the device retries over TCP, so we support TCP. We ask upstreams for at most 1232-byte UDP answers to avoid broken fragments. |
| 13 | Slow start after launching for a demo | Block list loaded in a compact pre-built format; cache saved to disk on stop and loaded on start, so the first lookups are already fast. |
| 14 | Wi-Fi delay from phones to my laptop | The demo command keeps the laptop awake while it runs. |

---

## 6. Edge cases

### 6.1 Starting and stopping

| What could go wrong | What we do |
|---|---|
| I stop the blocker while devices still point at it | Those devices (only those) can't open sites until set back to Automatic. My laptop is set back automatically on stop. The dashboard lists the other devices that still need switching back. |
| The blocker is closed by force or the laptop crashes, so the laptop's DNS isn't restored | A separate `restore` command puts the laptop's DNS back to automatic. The demo command also checks on start whether a previous run left things behind. |
| Port 53 is already taken | Windows Internet Connection Sharing holds `0.0.0.0:53`; the blocker binds the specific addresses (127.0.0.1, ::1, the Wi-Fi address) instead, which still works. If a hotspot does block it, the start command says what to turn off. |
| My laptop's address changes between demos (the router gives it a new one) | The dashboard always shows the current address. Devices set up in an earlier demo need the new one, or set back to Automatic after each demo (recommended). |
| A garbage or malformed DNS packet | Each packet is handled on its own and errors are caught; bad packets are ignored and the server never crashes. Tested by sending random bytes (fuzzing). |
| A block list download is empty or broken | Sanity check (for example at least 10,000 domains); otherwise keep the old list. |
| Dashboard crashes | DNS is a separate process, so it keeps working. |

### 6.2 Recognising devices

| What could go wrong | What we do |
|---|---|
| A new device starts asking | It appears on the dashboard as "New device" and is blocked from its first question: pointing it at the blocker was the opt-in. |
| Not knowing which device is which | Show its IP, its MAC address (from the laptop's ARP table, marked when it is a phone's random "private" MAC) and the name the router knows it by (e.g. "Galaxy-S23"); I rename it. |
| The same phone shows up as a new device in the next demo (new IP or random MAC) | A device with a known MAC is recognised automatically and keeps its name and history. The dashboard can forget devices; devices not seen for 30 days are removed. |
| IPv6: a device may also learn the router's IPv6 DNS and send some questions there, skipping the blocker | Devices are pointed at the laptop's IPv4 address. If the dashboard shows few questions from a device, IPv6 is the likely cause; the README explains how to turn it off on that device. |

### 6.3 Not breaking things

| What could go wrong | What we do |
|---|---|
| Blocking the "am I online?" checks makes devices say **No internet** | A built-in never-block list: `connectivitycheck.gstatic.com`, `clients3.google.com`, `www.msftconnecttest.com`, `dns.msftncsi.com`, `captive.apple.com`, … |
| EasyList filters that only apply as *third party* (`$third-party`) | DNS can't tell first from third party, so these are left out. Only plain `||domain^` filters are used. Because the best-known ad domains (doubleclick.net, google-analytics.com) are listed in EasyList only with such conditions, the **AdGuard DNS filter** (made for DNS blocking) is added. Total: about 214,000 domains. |
| EasyList exceptions (`@@||domain^`) | Honoured: those domains are removed from the DNS list. |
| A site or app breaks on a device | Dashboard: per-device list of recently blocked names with an **Allow this domain** button, and **Pause this device for 10 minutes**. |
| A change doesn't take effect immediately (devices and browsers remember old answers) | Blocked answers have a short TTL (10 s). The dashboard says "may take up to a minute; reload the page (Windows: `ipconfig /flushdns`)". Important for the live demo, so the demo command keeps TTLs short. |
| Local names (`router.lan`, `printer.local`) and reverse lookups for `192.168.x.x` | Never sent to the internet (private and useless there). Answered locally. |
| A loop: the laptop's DNS points at the blocker, and the blocker asks the laptop's DNS | The blocker always sends its own questions straight to the upstream servers (`1.1.1.1` etc.), never through the laptop's DNS setting, so there is no loop. |

### 6.4 Things that skip the blocker

| What | What we do |
|---|---|
| Chrome "Use secure DNS" | Automatic mode doesn't upgrade a home-network DNS, so it's fine. A custom provider set by the user skips us: turn it off on devices using the blocker. |
| Firefox's automatic encrypted DNS | Answer "no such domain" for `use-application-dns.net` (Firefox's own off switch). |
| iCloud Private Relay (iPhone / Mac) | Answer "no such domain" for `mask.icloud.com` and `mask-h2.icloud.com` (Apple's documented way). |
| Android "Private DNS" set to a provider | Skips us: set it to Automatic or Off on the demo phone. |
| Devices with a built-in DNS (Chromecast / Google TV use `8.8.8.8`) | Can't be fixed from our side. The dashboard hints "no questions from this device yet". Listed as a limitation. |
| Ads from the same domains as the content (YouTube, Instagram, Netflix) | Not blockable by DNS. Stated in the report. For the demo, use news sites. |
| VPN on a device | Skips us. That's fine. |

### 6.5 Security and privacy

| Risk | What we do |
|---|---|
| Becoming an "open resolver" that attackers use for DDoS attacks | Only answer questions from private home-network addresses; listen only on the home network. |
| Friends on the Wi-Fi changing settings on the dashboard | The dashboard only listens on 127.0.0.1, so only this laptop can open it (no password needed). It also refuses requests addressed to another host name (DNS rebinding) and changes sent from other websites. |
| Friends' privacy: their browsing shows up in my query log | Only devices that were pointed at the blocker ever reach it, so only they are logged. A **Clear logs** button, and an option to delete logs automatically when the demo stops. Tell friends before they join. |
| Windows firewall | Phones can only reach the blocker if port 53 is allowed. The start command adds a rule for the current network type, for devices on the same network only (`LocalSubnet`), and removes it on stop (needs admin). The Wi-Fi's network type is not changed. |

---

## 7. Tasks

Effort is a rough guess for one person.

**Stage 1: block list** (~1 day)
- [x] Build the DNS list from EasyList / EasyPrivacy (+ AdGuard DNS filter) with the existing parser: plain `||domain^` filters, minus exceptions, minus the never-block list
- [x] In-memory set with parent-domain matching
- [x] Unit tests: subdomains, exceptions, never-block, upper case, trailing dot

**Stage 2: DNS server core** (~3–4 days)
- [x] UDP + TCP listeners on IPv4 and IPv6 (port from config; 5300 during development, because Windows uses 5353 for mDNS)
- [x] Read and write DNS messages for all record types; ignore malformed ones
- [x] Upstream client: racing, timeouts, speed tracking, SERVFAIL fallback
- [x] Cache: TTL, negative caching, serve-stale, prefetch, coalescing, size limit (50,000 entries, least-recently-used removed first); saved on stop, loaded on start
- [x] Blocked answers: `0.0.0.0` / `::`, empty for other types, short TTL; Firefox / iCloud special names
- [x] **CNAME check**: if an answer is an alias (CNAME) that points to a blocked domain, block it too. Trackers hide behind a site's own subdomain this way (`metrics.news.com` → `news.tracker.com`).
- [x] Local names and private reverse lookups; home-network-only answering
- [x] Tests: a fake device (`127.0.0.1`) and a paused one (`127.0.0.2`) ask the same ad domain and must get different answers; fuzzing; manual `nslookup`

**Stage 3: devices and database** (~2 days)
- [x] SQLite tables: devices, allow/block rules, query log, hourly totals
- [x] In-memory device map; unknown devices added automatically (blocked from the first question); MAC from the ARP table, name from the router
- [x] Log writer thread (batched inserts, deletes old logs, "clear logs")
- [x] "Reload settings" message from the web process to the DNS process (through the launcher's private channel, no network port)

**Stage 4: dashboard** (~3 days)
- [x] Express API, reachable from this laptop only
- [x] Header: "Point devices to `<laptop address>`" with the steps from section 2
- [x] Devices page: list, rename, pause for 10 min, forget (same MAC is merged automatically), last seen, "still pointing at the blocker"
- [x] Overview: blocked today (per device on the Devices page), top blocked domains, cache hit rate, answer times, upstream health
- [x] Per-device query log with an **Allow this domain** button
- [x] Allow-list and extra block-list editor

**Stage 5: demo command** (~1–2 days)
- [x] `npm run dns:demo`: checks port 53 is free, adds the firewall rule, sets my laptop's DNS to the blocker, starts DNS + dashboard, opens the dashboard (built; first real run still to do)
- [x] Ctrl+C (or **Stop** on the dashboard): stops both, restores my laptop's DNS, removes the firewall rule, optionally clears logs, lists devices that still need switching back
- [x] `npm run dns:restore` for when the demo was closed by force
- [x] README: how to run a demo, how to point each kind of device, troubleshooting (`dns-blocker/README.md`)

**Stage 6: measurements for the report**: dropped (not needed for this project). One quick benchmark run was made: blocked/cached answers about 2 ms round trip on the laptop (0.23 ms inside the blocker), none lost at 200 questions per second, 77 MB memory, starts in 0.3 s.
- [ ] ~~Benchmark script~~: answer times (median, 95th, 99th percentile) for blocked / cached / uncached, compared with normal DNS, at 1, 50 and 200 questions per second
- [ ] ~~Page-load comparison~~: 10 popular sites × 5 runs, with and without the blocker (load time, data downloaded, number of requests)
- [ ] ~~A few days of my own laptop's statistics~~ (the dashboard shows them): questions per day, % blocked, top trackers

**Later (not in this build):** Way 2 (section 9), ML detection of unlisted ad domains,
schedules and per-device profiles, privacy report, encrypted connection to the upstream
(DNS-over-HTTPS).

---

## 8. Rollout: the safe order

Nothing on the router changes at any step. Only devices I set up myself are affected.

1. `npm run dns:dev` (port 5300); test with `nslookup -port=5300 doubleclick.net 127.0.0.1`. Nothing on the laptop changes.
2. Port 53; demo command sets my laptop's DNS to the blocker. Use it myself for a few days.
3. My own phone pointed at the laptop by hand.
4. First demo with a friend's phone.

**How to undo, at any step:** stop the blocker (the laptop's DNS is restored automatically,
or run `npm run dns:restore`), and set any other device's DNS back to Automatic.

---

## 9. Later: Way 2 (permanent at home)

Not part of this build; written down so the option isn't lost. The code stays the same;
only the setup differs.

- **What changes:** the router's DHCP settings hand out the blocker's address to every
  device, so devices don't need to be set by hand. Then every device in the house uses the
  blocker without anyone choosing, so a per-device **protected on/off** switch would have to
  come back (new devices, e.g. Dad's laptop, unprotected until ticked). Way 1 doesn't need
  it, because pointing a device by hand already is the choice.
- **What it needs:** an always-on machine (Raspberry Pi or spare PC; not my laptop), a
  router that lets me change the DNS it hands out and reserve fixed IPs, and IPv6 DNS
  advertisement turned off.
- **The catch:** the whole house then depends on the blocker. In Way 2 you don't "stop" it;
  you untick devices on the dashboard. Shutting it down would make everyone's sites slow
  (with a backup DNS set in the router) or stop working (without one). It would also need
  running as a service with automatic restart and a watchdog.

---

## 10. Done when

- [ ] A device pointed at the blocker gets ad domains blocked; a paused device gets exactly the same answers as normal DNS.
- [ ] The section 5 targets are met and measured.
- [ ] Starting a demo takes one command, and stopping it puts my laptop back exactly as it was.
- [ ] Devices I never pointed at the blocker (Dad's laptop) are never affected.
- [x] All tests pass (76), and the README explains how to run a demo.

---

## 11. Changes from the original plan

| Planned | Built | Why |
|---|---|---|
| A "protected" on/off switch per device | Every device that uses the blocker is blocked; only **Pause 10 min** | Pointing a device at the laptop by hand already is the choice (Way 1) |
| EasyList + EasyPrivacy only (~90,000 domains) | + AdGuard DNS filter (~214,000 domains) | The best-known ad domains appear in EasyList only with browser-only conditions |
| `dns-packet` library | Own DNS message code (`src/dns/wire.js`) | Full control over the fast path; no extra package |
| Port 5353 for development | Port 5300 | Windows already uses 5353 (mDNS) |
| Dashboard password | Dashboard only on 127.0.0.1, with Host / Origin checks | Friends can't reach it at all; nothing to remember |
| MAC maker ("Apple") | Name from the router + "private MAC" marker | Phones use random MACs, so the maker is usually unknown |
| "Merge devices" button | Same MAC recognised automatically; "Forget" | Less to do by hand |
| Firewall rule for the Private profile only | Rule for the current network type, same-network devices only | The home Wi-Fi is set to Public on this laptop; changing that was avoided |
| Listen on 0.0.0.0 | Listen on 127.0.0.1, ::1 and the Wi-Fi address | Windows Internet Connection Sharing holds 0.0.0.0:53 |
| Stage 6 measurements | Dropped | Not needed for this project |
