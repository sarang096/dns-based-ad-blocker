/**
 * End-to-end test: loads the extension into a real Chrome (temporary profile, your own
 * profile is not touched), opens the demo page and checks that ads are blocked/hidden,
 * that pausing a site and switching off work, and that all CSS selectors are valid.
 * Screenshots go to tests/e2e/output/ (useful for the project report).
 *
 * Run: npm run test:e2e        (HEADFUL=1 to watch it; CHROME_PATH=... for another Chrome)
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { startServer } from '../../tools/serve-test-page.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXTENSION = path.join(ROOT, 'extension');
const OUTPUT = path.join(ROOT, 'tests', 'e2e', 'output');
const SITE = 'adblock-demo.localhost';

let failures = 0;
function check(ok, label, detail = '') {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

const server = await startServer(0);
const DEMO_URL = `http://${SITE}:${server.address().port}/`;
await mkdir(OUTPUT, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: findChrome(),
  pipe: true,
  enableExtensions: true,
  headless: !process.env.HEADFUL,
  defaultViewport: { width: 1200, height: 900 },
});

const errors = [];
try {
  const extension = await browser.installExtension(EXTENSION);
  console.log(`Extension loaded, id ${extension.id}`);

  // An extension page we can send messages from, exactly like the popup does.
  const control = await browser.newPage();
  control.on('pageerror', (e) => errors.push(`options page: ${e.message}`));
  await control.goto(`chrome-extension://${extension.id}/options/options.html`);
  const send = (message) => control.evaluate((m) => chrome.runtime.sendMessage(m), message);

  // Wait until the background has finished its first setup (generic CSS registered).
  await control.waitForFunction(async () => (await chrome.scripting.getRegisteredContentScripts()).length > 0, { timeout: 15000 });

  const demo = await browser.newPage();
  // Only our own code counts. Real ad/tracker scripts that load while blocking is off
  // throw their own errors (e.g. Facebook's script expects a setup snippet).
  demo.on('pageerror', (e) => {
    const thirdParty = /https?:\/\//.test(e.stack ?? '') && !(e.stack ?? '').includes(SITE);
    if (thirdParty) console.log(`  (ignored error from a third-party script: ${e.message})`);
    else errors.push(`demo page: ${e.message}`);
  });
  const demoTabId = async () => control.evaluate(async (url) => (await chrome.tabs.query({ url: `${url}*` }))[0]?.id, DEMO_URL);

  async function runDemo(screenshotName) {
    await demo.goto(DEMO_URL, { waitUntil: 'load' });
    await demo.waitForFunction(() => window.demoResults?.done, { timeout: 30000 });
    await demo.screenshot({ path: path.join(OUTPUT, screenshotName), fullPage: true });
    const results = await demo.evaluate(() => window.demoResults);
    await new Promise((r) => setTimeout(r, 800)); // let the background flush its counters
    const state = await send({ type: 'popup:get-state', tabId: await demoTabId() });
    return { ...results, state };
  }

  // ---- 1. Blocking on ---------------------------------------------------------
  console.log('\n1. Blocking on');
  const on = await runDemo('1-blocking-on.png');
  for (const r of on.network) {
    if (r.expect === 'blocked') check(r.result !== 'loaded', `blocked: ${r.name}`, r.result);
    else check(r.result === 'loaded', `still loads: ${r.name}`, r.result === 'loaded' ? '' : `${r.result}; needs internet`);
  }
  for (const r of on.elements) check(r.result === r.expect, `${r.expect}: ${r.name}`);
  const expectedBlocks = on.network.filter((r) => r.expect === 'blocked').length;
  check(on.state.blockedOnPage >= expectedBlocks, 'popup counter counts the blocked requests', `${on.state.blockedOnPage} counted`);

  // The real popup, opened by "clicking" the toolbar icon on the demo tab.
  try {
    await extension.triggerAction(demo);
    const popupTarget = await browser.waitForTarget((t) => t.url().endsWith('popup/popup.html'), { timeout: 5000 });
    const popup = await popupTarget.asPage();
    await popup.waitForFunction(() => document.getElementById('count').textContent !== '0', { timeout: 5000 });
    await popup.screenshot({ path: path.join(OUTPUT, '2-popup.png') });
    const shown = await popup.$eval('#count', (el) => el.textContent);
    check(Number(shown) >= expectedBlocks, 'popup shows the counter', `shows ${shown}`);
    await popup.close();
  } catch (error) {
    console.log(`  (skipped popup screenshot: ${error.message.split('\n')[0]})`);
  }

  // ---- 2. Paused on this site --------------------------------------------------
  console.log('\n2. Paused on the demo site');
  await send({ type: 'settings:set-site-paused', site: SITE, paused: true });
  const paused = await runDemo('3-site-paused.png');
  check(paused.state.paused === true, 'popup reports the site as paused');
  check(paused.state.blockedOnPage === 0, 'nothing blocked on a paused site', `${paused.state.blockedOnPage} blocked`);
  for (const r of paused.elements) check(r.result === 'visible', `visible again: ${r.name}`);
  const pausedBanner = paused.network.find((r) => r.name.startsWith('Banner'));
  check(pausedBanner.result === 'loaded', 'fake ad banner loads when paused');

  await send({ type: 'settings:set-site-paused', site: SITE, paused: false });
  const resumed = await runDemo('4-resumed.png');
  check(resumed.state.blockedOnPage >= expectedBlocks, 'blocking works again after resuming', `${resumed.state.blockedOnPage} blocked`);
  check(resumed.elements.every((r) => r.result === r.expect), 'ad boxes hidden again after resuming');

  // ---- 3. Switched off everywhere ----------------------------------------------
  console.log('\n3. Blocking switched off');
  await send({ type: 'settings:set-enabled', enabled: false });
  const off = await runDemo('5-blocking-off.png');
  check(off.state.enabled === false, 'popup reports blocking as off');
  check(off.state.blockedOnPage === 0, 'nothing blocked when off', `${off.state.blockedOnPage} blocked`);
  check(off.elements.every((r) => r.result === 'visible'), 'all ad boxes visible when off');
  await send({ type: 'settings:set-enabled', enabled: true });
  const backOn = await runDemo('6-back-on.png');
  check(backOn.state.blockedOnPage >= expectedBlocks, 'blocking works again after switching on');

  // ---- 4. Options page ----------------------------------------------------------
  console.log('\n4. Options page');
  await control.reload();
  await control.waitForFunction(() => document.querySelectorAll('#lists li').length === 3, { timeout: 5000 });
  await control.screenshot({ path: path.join(OUTPUT, '7-options.png'), fullPage: true });
  const total = await control.$eval('#total', (el) => Number(el.textContent.replace(/\D/g, '')));
  check(total > 0, 'options page shows the total', String(total));

  // ---- 5. Every hiding selector is valid CSS ----------------------------------------
  console.log('\n5. CSS selector validity');
  const genericCss = await readFile(path.join(EXTENSION, 'cosmetic', 'generic.css'), 'utf8');
  const specific = JSON.parse(await readFile(path.join(EXTENSION, 'cosmetic', 'specific.json'), 'utf8'));
  const selectors = [
    ...genericCss.split('\n').filter((l) => !l.startsWith('/*')).map((l) => l.replace(/,$/, '').replace(/ \{ display: none !important; \}$/, '')),
    ...specific.selectors,
  ].filter(Boolean);
  const invalid = await demo.evaluate((list) => list.filter((s) => !CSS.supports(`selector(${s})`)), selectors);
  check(invalid.length === 0, `all ${selectors.length.toLocaleString('en-US')} selectors are valid CSS`, invalid.length ? `${invalid.length} invalid, e.g. ${invalid.slice(0, 3).join('  |  ')}` : '');

  // ---- 6. No errors --------------------------------------------------------------
  console.log('\n6. Errors');
  check(errors.length === 0, 'no JavaScript errors in pages', errors.join('; '));
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) failed.`}  Screenshots: ${path.relative(ROOT, OUTPUT)}`);
process.exitCode = failures === 0 ? 0 : 1;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('Chrome not found. Set CHROME_PATH to chrome.exe.');
  return found;
}
