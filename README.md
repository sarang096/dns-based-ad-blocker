# Adblocker

A college project (Engineering, semester 6) that blocks ads and trackers in two different
ways. Both are built on the public [EasyList](https://easylist.to/) and EasyPrivacy filter
lists, and both are written in JavaScript.

1. **A Chrome extension** (Manifest V3), described below. Everything runs in the
   browser; nothing is sent anywhere.
2. **A DNS blocker** for devices on a home Wi-Fi network (phones, TVs, other laptops), with
   a web dashboard. It runs on one computer, only while you want it on, and the router is
   never changed. See [dns-blocker/README.md](dns-blocker/README.md).

The two cover different things: the DNS blocker works for every app on every device that
uses it; the extension can also hide the empty boxes ads leave behind inside Chrome. They
don't depend on each other, and you can use either one alone.

## Requirements

- **Node.js 22 or newer** (tested on 22.17). The DNS blocker uses Node's built-in SQLite.
- **Google Chrome** for the extension.
- **Windows** for the DNS blocker's real demo mode (it sets the computer's DNS and
  firewall). Its safe test mode runs on any system.

Then, from the project folder:

```
npm install
```

## Chrome extension

- **Network blocking:** ad and tracker requests are stopped before they download.
- **Element hiding:** the empty boxes that ads leave behind are hidden with CSS.
- **Popup:** on/off switch, "pause on this site", and a live count of blocked requests.
- **Options page:** paused sites, statistics for the last 7 days, filter list dates.

### Try it

1. Open `chrome://extensions`, switch on **Developer mode** (top right).
2. Click **Load unpacked** and choose the `extension` folder.
3. Pin the extension (puzzle-piece icon) and open any news site.

To show it working without the internet in the way, run the demo page:

```
npm run demo
```

Then open http://adblock-demo.localhost:8080. The panel at the bottom of the page shows
which requests were blocked and which ad boxes were hidden. Switch the extension off in
the popup to see the ads come back.

### How it works

```
filters/raw/easylist.txt ─┐                       extension/rules/*.json       (Chrome blocks requests)
filters/raw/easyprivacy.txt ├─ tools/build-filters ─► extension/cosmetic/generic.css (hidden on every site)
filters/custom.txt ─────────┘                       extension/cosmetic/specific.json (hidden per site)
```

**Build time (on the developer's computer).** EasyList is written in Adblock Plus syntax,
which Chrome cannot read. `tools/build-filters.mjs` converts it:

| Step | File | What it does |
|---|---|---|
| Parse | `tools/lib/abp-parser.mjs` | Reads one filter line and works out what kind it is |
| Convert | `tools/lib/to-dnr.mjs` | Turns blocking filters into Chrome `declarativeNetRequest` rules |
| Collect | `tools/lib/cosmetic-collector.mjs` | Turns `##selector` filters into CSS |

Chrome guarantees an extension only 30,000 rules, but the two lists have about 115,000
blocking filters. About 98,000 of them just block a whole domain (`||adserver.com^`), and
one Chrome rule can hold a list of domains, so they are merged. Result: **~112,000 filters
become ~13,000 Chrome rules** and nothing has to be dropped for space. The build prints
what was converted and what was skipped and why (for example pop-up filters, which Chrome
rules cannot target).

**Run time (in the browser).**

| Part | File | Role |
|---|---|---|
| Manifest | `extension/manifest.json` | Name, permissions, rule lists, scripts |
| Background service worker | `extension/background.js` | The "backend" in the browser: applies settings, counts blocks, answers the popup |
| Settings | `extension/lib/settings.js` | The only place settings are stored (`chrome.storage`) |
| Blocking | `extension/lib/blocking.js` | Switches rule lists on/off, adds the "paused sites" rule |
| Element hiding | `extension/lib/cosmetic.js`, `extension/content/hide-ads.js` | Picks and injects the CSS for each page |
| Statistics | `extension/lib/stats.js` | Counts requests that failed with `ERR_BLOCKED_BY_CLIENT` |
| Popup / options | `extension/popup/`, `extension/options/` | The user interface (the "frontend") |

The popup and options page never change anything themselves: they send messages to the
background, which does the work. Only the extension's own pages may change settings.

## Commands

| Command | What it does |
|---|---|
| `npm install` | Installs Express (DNS dashboard) and the test tool |
| `npm run fetch-lists` | Downloads the latest EasyList / EasyPrivacy (and the AdGuard DNS filter) into `filters/raw/` |
| `npm run build` | Converts the lists for the extension, draws the icons, builds the DNS block list |
| `npm test` | All unit and integration tests (extension and DNS blocker) |
| `npm run test:e2e` | Loads the extension in Chrome and tests it on the demo page; screenshots go to `tests/e2e/output/` |
| `npm run demo` | Serves the demo page at http://adblock-demo.localhost:8080 |
| `npm run dns:build` | Builds the DNS block list (`dns-blocker/data/blocklist.json`) |
| `npm run dns:dev` | DNS blocker in safe mode: port 5300, nothing on the computer changes |
| `npm run dns:demo` | DNS blocker for a real demo (Windows; asks for permission) |
| `npm run dns:restore` | Puts the computer's DNS back if a demo was closed by force |

After changing the filter lists or `filters/custom.txt`, run `npm run build` and press the
reload button on the extension in `chrome://extensions`.

## Our own filter list

`filters/custom.txt` holds the project's own filters, in the same syntax as EasyList.
It currently has the rules the demo page uses.

## Known limitations of the extension

- Pop-up filters (`$popup`), regular-expression filters, and uBlock/AdGuard-only syntax
  (scriptlets, `#?#` procedural filters) are not converted. The build summary lists them.
- The blocked counter counts every request Chrome reports as blocked by an extension, so
  another installed ad blocker would add to it.
- YouTube video ads come from the same servers as the videos and are not blocked.
- The filter lists are bundled with the extension. Automatic updates are planned for
  phase 2 (backend).

## Roadmap

- **Next:** custom filters typed by the user, element picker ("click an ad to block it"),
  charts on the options page.
- **Done in phase 2:** the DNS blocker, with a Node + Express backend, SQLite database and
  web dashboard (`dns-blocker/`).
- **Later:** automatic filter list updates, running the DNS blocker permanently on an
  always-on machine for the whole household (the idea is described in `plan.md`),
  broken-site reports.

## Credits

Filter lists: [EasyList and EasyPrivacy](https://easylist.to/) by The EasyList authors,
licensed under GPLv3 / CC BY-SA 3.0. The generated files in `extension/rules/` and
`extension/cosmetic/` are derived from them. The DNS blocker also uses the
[AdGuard DNS filter](https://github.com/AdguardTeam/AdGuardSDNSFilter) (GPLv3).
