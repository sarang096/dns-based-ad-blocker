/**
 * Options page (frontend). Like the popup, it asks the background for data and sends
 * changes back as messages.
 */
import { parseSiteInput } from '../lib/domain.js';

const $ = (id) => document.getElementById(id);
const send = (message) => chrome.runtime.sendMessage(message);
const formatNumber = (n) => n.toLocaleString();

async function render() {
  const { settings, totals, today } = await send({ type: 'options:get-state' });

  $('enabled').checked = settings.enabled;
  $('today').textContent = formatNumber(totals.byDay[today] ?? 0);
  $('total').textContent = formatNumber(totals.total);
  renderBars(totals.byDay, today);
  renderSites(settings.pausedSites);
}

function renderBars(byDay, today) {
  const days = [];
  const date = new Date(`${today}T12:00:00`);
  for (let i = 0; i < 7; i++) {
    const key = date.toLocaleDateString('en-CA');
    days.push({ key, label: i === 0 ? 'Today' : date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' }), n: byDay[key] ?? 0 });
    date.setDate(date.getDate() - 1);
  }
  const max = Math.max(1, ...days.map((d) => d.n));
  $('bars').replaceChildren(
    ...days.map(({ label, n }) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = label;
      const track = document.createElement('span');
      const bar = document.createElement('span');
      bar.className = 'bar';
      bar.style.display = n > 0 ? 'block' : 'none';
      bar.style.width = `${(n / max) * 100}%`;
      track.append(bar);
      const count = document.createElement('span');
      count.className = 'n';
      count.textContent = formatNumber(n);
      li.append(name, track, count);
      return li;
    }),
  );
}

function renderSites(sites) {
  $('no-sites').hidden = sites.length > 0;
  $('site-list').replaceChildren(
    ...sites.map((site) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = site;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'button';
      remove.textContent = 'Resume blocking';
      remove.addEventListener('click', () => send({ type: 'settings:set-site-paused', site, paused: false }));
      li.append(name, remove);
      return li;
    }),
  );
}

async function renderLists() {
  const meta = await fetch(chrome.runtime.getURL('filters-meta.json')).then((r) => r.json());
  $('lists').replaceChildren(
    ...meta.lists.map((list) => {
      const li = document.createElement('li');
      const name = document.createElement(list.homepage ? 'a' : 'span');
      name.className = 'name';
      name.textContent = list.name;
      if (list.homepage) {
        name.href = list.homepage;
        name.target = '_blank';
        name.rel = 'noopener';
      }
      const updated = document.createElement('span');
      updated.className = 'muted';
      updated.textContent = list.lastModified ? `Updated ${list.lastModified}` : `Version ${list.version ?? '-'}`;
      li.append(name, updated);
      return li;
    }),
  );
}

$('enabled').addEventListener('change', (event) => send({ type: 'settings:set-enabled', enabled: event.target.checked }));

$('add-site').addEventListener('submit', async (event) => {
  event.preventDefault();
  const site = parseSiteInput($('site-input').value);
  $('site-error').textContent = site ? '' : 'Enter a site such as example.com';
  if (!site) return;
  await send({ type: 'settings:set-site-paused', site, paused: true });
  $('site-input').value = '';
});

// Re-render whenever settings or counts change (also from the popup).
let pending = false;
chrome.storage.onChanged.addListener(() => {
  if (pending) return;
  pending = true;
  setTimeout(() => {
    pending = false;
    render();
  }, 250);
});

render();
renderLists();
