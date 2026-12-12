/*
 * Demo page logic: requests a few real ad/tracker scripts plus normal content, then
 * reports which ones were blocked and which page elements are hidden.
 * The results are also stored in window.demoResults for the automated test.
 */
(() => {
  // Real third-party ad and tracker scripts that EasyList / EasyPrivacy block.
  const SHOULD_BLOCK = [
    ['Google ad manager (gpt.js)', 'https://securepubads.g.doubleclick.net/tag/js/gpt.js'],
    ['Google AdSense', 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js'],
    ['Amazon ads', 'https://c.amazon-adsystem.com/aax2/apstag.js'],
    ['Google Analytics', 'https://www.google-analytics.com/analytics.js'],
    ['Facebook pixel', 'https://connect.facebook.net/en_US/fbevents.js'],
    ['Twitter/X ads pixel', 'https://static.ads-twitter.com/uwt.js'],
  ];
  // Normal content that must keep working.
  const SHOULD_LOAD = [['Wikipedia logo (normal third-party image)', 'https://www.wikipedia.org/static/favicon/wikipedia.ico', 'img']];

  function load(url, kind) {
    return new Promise((resolve) => {
      const el = document.createElement(kind === 'img' ? 'img' : 'script');
      const timer = setTimeout(() => resolve('timeout'), 8000);
      el.onload = () => { clearTimeout(timer); resolve('loaded'); };
      el.onerror = () => { clearTimeout(timer); resolve('failed'); };
      el.src = url;
      if (kind === 'img') el.hidden = true;
      document.body.append(el);
    });
  }

  function imageResult(img) {
    if (img.complete) return Promise.resolve(img.naturalWidth > 0 ? 'loaded' : 'failed');
    return new Promise((resolve) => {
      img.addEventListener('load', () => resolve('loaded'), { once: true });
      img.addEventListener('error', () => resolve('failed'), { once: true });
    });
  }

  const networkPromise = Promise.all([
    ...SHOULD_BLOCK.map(async ([name, url]) => ({ name, expect: 'blocked', result: await load(url, 'script') })),
    ...SHOULD_LOAD.map(async ([name, url, kind]) => ({ name, expect: 'loaded', result: await load(url, kind) })),
    ...[...document.querySelectorAll('[data-network-check]')].map(async (img) => ({
      name: img.dataset.networkCheck,
      expect: 'blocked',
      result: await imageResult(img),
    })),
  ]);

  function checkElements() {
    return [...document.querySelectorAll('[data-check]')].map((el) => {
      const hidden = getComputedStyle(el).display === 'none';
      const isAd = el.classList.contains('fake-ad') || el.classList.contains('demo-sponsored-post');
      return { name: el.dataset.check, expect: isAd ? 'hidden' : 'visible', result: hidden ? 'hidden' : 'visible' };
    });
  }

  function fillTable(id, rows, isOk) {
    const body = document.querySelector(`#${id} tbody`);
    body.replaceChildren(
      ...rows.map((row) => {
        const tr = document.createElement('tr');
        const ok = isOk(row);
        for (const [text, cls] of [[row.name], [row.expect], [row.shown ?? row.result, ok ? 'ok' : 'bad']]) {
          const td = document.createElement('td');
          td.textContent = text;
          if (cls) td.className = cls;
          tr.append(td);
        }
        return tr;
      }),
    );
  }

  async function report() {
    const network = (await networkPromise).map((r) => ({
      ...r,
      // A failed request we expected to be blocked = blocked.
      shown: r.expect === 'blocked' ? (r.result === 'loaded' ? 'loaded' : 'blocked') : r.result,
    }));
    const elements = checkElements();
    const netOk = (r) => r.shown === r.expect;
    const elOk = (r) => r.result === r.expect;
    fillTable('network-table', network, netOk);
    fillTable('element-table', elements, elOk);

    const adsBlocked = network.filter((r) => r.expect === 'blocked' && netOk(r)).length;
    const adsTotal = network.filter((r) => r.expect === 'blocked').length;
    const adsHidden = elements.filter((r) => r.expect === 'hidden' && elOk(r)).length;
    const adsBoxes = elements.filter((r) => r.expect === 'hidden').length;
    const brokenNormal = [...network, ...elements].filter((r) => (r.expect === 'loaded' || r.expect === 'visible') && !(netOk(r) || elOk(r)));
    document.getElementById('summary').textContent =
      `${adsBlocked} of ${adsTotal} ad/tracker requests blocked · ${adsHidden} of ${adsBoxes} ad boxes hidden · ` +
      (brokenNormal.length ? `${brokenNormal.length} normal item(s) affected` : 'normal content untouched');

    window.demoResults = { network, elements, done: true };
  }

  document.getElementById('recheck').addEventListener('click', report);
  // Site-specific hiding CSS arrives a moment after the page starts; wait a little.
  window.addEventListener('load', () => setTimeout(report, 1000));
})();
