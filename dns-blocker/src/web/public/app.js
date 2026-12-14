/**
 * Dashboard page. Plain JavaScript, no framework.
 *
 * Every name shown here (domains, device names) comes from devices on the network, so
 * it is always inserted as text (textContent), never as HTML: a device could otherwise
 * send a "domain" containing a script.
 */
const REFRESH_MS = 3000;
const $ = (id) => document.getElementById(id);

let activeTab = 'overview';
let selectedDevice = null; // { id, label }
let logFilter = 'all';
let lastOverview = null;
let refreshTimer = null;
let stopped = false;

// ---- small helpers ------------------------------------------------------------------

/** h('td', { class: 'num', text: '12' }, child, ...) */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child != null) el.append(child);
  return el;
}

const SVG = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}) {
  const el = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') el.setAttribute('class', value);
    else if (key === 'text') el.textContent = value;
    else el.setAttribute(key, value);
  }
  return el;
}

const int = (n) => Number(n).toLocaleString('en-US');
const compact = (n) => (n >= 10_000 ? new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n) : int(n));
const pct = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '–');
const ms = (value) => (value == null ? '–' : value < 0.1 ? '<0.1 ms' : value < 10 ? `${value.toFixed(1)} ms` : `${Math.round(value)} ms`);
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const hourLabel = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

function ago(ts) {
  if (!ts) return 'never';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 10) return 'just now';
  if (sec < 60) return `${sec} s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  if (sec < 86_400) return `${Math.round(sec / 3600)} h ago`;
  return new Date(ts).toLocaleDateString();
}

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

let toastTimer;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

const CHANGE_NOTE = 'Devices may take up to a minute to notice; reload the page on the device.';

// ---- tabs ---------------------------------------------------------------------------

function showTab(name) {
  activeTab = name;
  $('tooltip').hidden = true;
  for (const button of document.querySelectorAll('[role=tab]')) {
    const selected = button.dataset.tab === name;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    $(`tab-${button.dataset.tab}`).hidden = !selected;
  }
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  refresh();
}

// ---- overview -----------------------------------------------------------------------

async function loadOverview() {
  const data = await api('/api/overview');
  lastOverview = data;
  renderHeader(data);
  const { today, live } = data;
  $('hero').textContent = int(today.blocked);
  $('hero-sub').textContent = today.queries ? `${pct(today.blocked, today.queries)} of ${int(today.queries)} questions` : 'No questions yet today';
  $('kpi-queries').textContent = int(today.queries);
  $('kpi-cache').textContent = live?.cacheHitRate == null ? '–' : `${Math.round(live.cacheHitRate * 100)}%`;
  $('kpi-fast').textContent = ms(live?.fast?.p95Ms);
  $('kpi-upstream').textContent = ms(live?.upstreamPath?.avgMs);
  renderChart(data.hourly);
  renderChartTable(data.hourly);
  renderTopBlocked(data.topBlocked);
  renderUpstreams(live);
}

function renderHeader(data) {
  const mode = $('mode');
  mode.textContent = data.mode === 'dev' ? `Dev mode · port ${data.dnsPort}` : 'Running';
  mode.classList.toggle('live', data.mode !== 'dev');
  const point = $('point');
  if (point.dataset.rendered === `${data.mode}|${data.address}`) return;
  point.dataset.rendered = `${data.mode}|${data.address}`;
  point.replaceChildren();
  if (data.mode === 'dev') {
    point.append('Dev mode: nothing on this laptop was changed. Try ', h('code', { text: `nslookup -port=${data.dnsPort} doubleclick.net 127.0.0.1` }));
    return;
  }
  point.append(
    'Point devices to ',
    h('strong', { text: data.address ?? '?' }),
    h(
      'details',
      {},
      h('summary', { text: 'How?' }),
      h(
        'ul',
        {},
        h('li', { text: 'iPhone: Settings → Wi-Fi → ⓘ → Configure DNS → Manual → replace the servers with this address.' }),
        h('li', { text: 'Android: Wi-Fi → network → Edit → Advanced → IP settings: Static → DNS 1 = this address. Private DNS must be Off or Automatic.' }),
        h('li', { text: 'Windows: Settings → Network → Wi-Fi → your network → DNS server assignment → Edit → Manual → IPv4.' }),
        h('li', { text: 'Afterwards, set the device back to Automatic, or it loses internet when the blocker stops.' }),
      ),
    ),
  );
}

function niceTicks(max) {
  const raw = Math.max(max, 1) / 3;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((v) => v >= raw);
  const ticks = [];
  for (let v = 0; v < max + step; v += step) {
    ticks.push(Math.round(v));
    if (v >= max) break;
  }
  return ticks.length > 1 ? ticks : [0, step];
}

/** A column segment with 4px rounded corners on top and a square bottom. */
function topRounded(x, y, w, height, r = 4) {
  r = Math.min(r, height, w / 2);
  return `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + height}Z`;
}

function renderChart(hourly) {
  const box = $('chart');
  $('tooltip').hidden = true; // the column under the pointer is about to be replaced
  const width = Math.max(box.clientWidth, 320);
  const height = 220;
  const m = { top: 10, right: 4, bottom: 26, left: 44 };
  const plotW = width - m.left - m.right;
  const plotH = height - m.top - m.bottom;
  const ticks = niceTicks(Math.max(...hourly.map((d) => d.queries)));
  const top = ticks.at(-1);
  const y = (v) => m.top + plotH - (v / top) * plotH;
  const band = plotW / hourly.length;
  const barW = Math.min(24, band * 0.7);

  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, height, role: 'img', 'aria-label': 'Questions per hour, blocked and allowed, last 24 hours. A table version follows.' });
  for (const t of ticks) {
    if (t > 0) svg.append(s('line', { class: 'gridline', x1: m.left, x2: width - m.right, y1: y(t), y2: y(t) }));
    svg.append(s('text', { x: m.left - 8, y: y(t) + 4, 'text-anchor': 'end', text: t >= 10_000 ? compact(t) : int(t) }));
  }

  hourly.forEach((d, i) => {
    const x = m.left + i * band + (band - barW) / 2;
    const group = s('g', { class: 'column' });
    const allowed = d.queries - d.blocked;
    const blockedH = (d.blocked / top) * plotH;
    const allowedH = (allowed / top) * plotH;
    if (d.blocked > 0) {
      const shape = allowed > 0 ? s('rect', { x, y: y(0) - blockedH, width: barW, height: blockedH }) : s('path', { d: topRounded(x, y(0) - blockedH, barW, blockedH) });
      shape.setAttribute('class', 'blocked');
      group.append(shape);
    }
    if (allowed > 0) {
      const gap = d.blocked > 0 ? 2 : 0; // 2px of surface between stacked segments
      const segH = Math.max(allowedH - gap, 1);
      group.append(s('path', { class: 'allowed', d: topRounded(x, y(0) - blockedH - gap - segH, barW, segH) }));
    }
    svg.append(group);

    const hour = new Date(d.hour).getHours();
    if (hour % 3 === 0) svg.append(s('text', { x: m.left + i * band + band / 2, y: height - 6, 'text-anchor': 'middle', text: hourLabel(d.hour) }));

    // The whole column slot is the hover/focus target, not just the painted bar.
    const hit = s('rect', {
      class: 'hit',
      x: m.left + i * band,
      y: m.top,
      width: band,
      height: plotH,
      tabindex: 0,
      'aria-label': `${hourLabel(d.hour)}: ${int(d.queries)} questions, ${int(d.blocked)} blocked`,
    });
    const show = (event) => {
      group.classList.add('active');
      showChartTooltip(d, event, hit);
    };
    const hide = () => {
      group.classList.remove('active');
      $('tooltip').hidden = true;
    };
    hit.addEventListener('pointermove', show);
    hit.addEventListener('focus', show);
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('blur', hide);
    svg.append(hit);
  });
  svg.append(s('line', { class: 'baseline', x1: m.left, x2: width - m.right, y1: y(0), y2: y(0) }));
  box.replaceChildren(svg);
}

function showChartTooltip(d, event, target) {
  const tip = $('tooltip');
  const end = d.hour + 3_600_000;
  // Values lead, labels follow; a short line in the series colour is the key.
  const row = (colorVar, value, label) => {
    const key = h('span', { class: 'key' });
    key.style.background = `var(${colorVar})`;
    return h('div', { class: 'row' }, key, h('strong', { text: value }), h('span', { class: 'muted', text: label }));
  };
  tip.replaceChildren(
    h('div', { class: 'title', text: `${hourLabel(d.hour)}–${hourLabel(end)}` }),
    h('div', { class: 'row' }, h('strong', { text: int(d.queries) }), h('span', { class: 'muted', text: 'questions' })),
    row('--series-blocked', int(d.blocked), `blocked (${pct(d.blocked, d.queries)})`),
    row('--series-allowed', int(d.queries - d.blocked), 'allowed'),
  );
  tip.hidden = false;
  const rect = target.getBoundingClientRect();
  const px = event?.clientX ?? rect.left + rect.width / 2;
  const py = event?.clientY ?? rect.top + rect.height / 2;
  const tipRect = tip.getBoundingClientRect();
  const left = px + 14 + tipRect.width > window.innerWidth ? px - 14 - tipRect.width : px + 14;
  tip.style.left = `${Math.max(4, left)}px`;
  tip.style.top = `${Math.max(4, py - tipRect.height - 10)}px`;
}

function renderChartTable(hourly) {
  const table = $('chart-table');
  table.replaceChildren(
    h('thead', {}, h('tr', {}, h('th', { text: 'Hour' }), h('th', { class: 'num', text: 'Questions' }), h('th', { class: 'num', text: 'Blocked' }), h('th', { class: 'num', text: 'Blocked %' }))),
    h(
      'tbody',
      {},
      [...hourly].reverse().map((d) =>
        h('tr', {}, h('td', { text: hourLabel(d.hour) }), h('td', { class: 'num', text: int(d.queries) }), h('td', { class: 'num', text: int(d.blocked) }), h('td', { class: 'num', text: pct(d.blocked, d.queries) })),
      ),
    ),
  );
}

function renderTopBlocked(rows) {
  const list = $('top');
  $('top-empty').hidden = rows.length > 0;
  const max = Math.max(1, ...rows.map((r) => r.count));
  list.replaceChildren(
    ...rows.map((r) => {
      const bar = h('div', { class: 'bar' });
      bar.style.width = `${(r.count / max) * 100}%`;
      return h(
        'li',
        {},
        h('span', { class: 'name', text: r.name }),
        h('div', { class: 'track', 'aria-hidden': 'true' }, bar),
        h('span', { class: 'count', text: int(r.count) }),
        h('button', { class: 'button small', type: 'button', text: 'Allow', title: `Stop blocking ${r.name}`, onclick: () => addRule(r.name, 'allow') }),
      );
    }),
  );
}

function renderUpstreams(live) {
  const table = $('upstreams');
  if (!live) {
    table.replaceChildren();
    $('blocklist-info').textContent = 'The DNS process is not answering.';
    return;
  }
  table.replaceChildren(
    h('thead', {}, h('tr', {}, h('th', { text: 'Server' }), h('th', { class: 'num', text: 'Average' }), h('th', { class: 'num', text: 'Answers' }), h('th', { class: 'num', text: 'Failures' }), h('th', { text: 'Status' }))),
    h(
      'tbody',
      {},
      live.upstreams.map((u) =>
        h(
          'tr',
          {},
          h('td', { text: u.address }),
          h('td', { class: 'num', text: ms(u.avgMs) }),
          h('td', { class: 'num', text: int(u.answers) }),
          h('td', { class: 'num', text: int(u.failures) }),
          h('td', {}, statusBadge(u.healthy ? 'good' : 'bad', u.healthy ? 'Healthy' : 'Failing', u.lastError)),
        ),
      ),
    ),
  );
  const info = live.blocklist;
  $('blocklist-info').textContent = info
    ? `Block list: ${int(info.domains)} domains from ${info.sources.filter((x) => x.domains > 0).map((x) => x.name).join(', ')} · built ${new Date(info.builtAt).toLocaleString()}`
    : '';
}

function statusBadge(kind, label, title) {
  const icon = { good: '✓', bad: '✕', paused: 'Ⅱ' }[kind];
  return h('span', { class: `status ${kind}`, title }, h('span', { class: 'icon', 'aria-hidden': 'true', text: icon }), label);
}

// ---- devices ------------------------------------------------------------------------

function deviceLabel(d) {
  if (d.name) return d.name;
  if (d.isThisLaptop) return 'This laptop';
  return d.hostname || 'New device';
}

async function loadDevices() {
  const devices = await api('/api/devices');
  $('devices-empty').hidden = devices.length > 0;
  const now = Date.now();
  $('devices').replaceChildren(
    h(
      'thead',
      {},
      h('tr', {}, h('th', { text: 'Device' }), h('th', { text: 'Last seen' }), h('th', { class: 'num', text: 'Questions today' }), h('th', { class: 'num', text: 'Blocked today' }), h('th', { text: 'Ad blocking' }), h('th', {})),
    ),
    h(
      'tbody',
      {},
      devices.map((d) => {
        const paused = d.pausedUntil > now;
        const meta = [d.ip, d.mac && `${d.mac}${d.randomMac ? ' (private MAC)' : ''}`, d.name && d.hostname && d.hostname !== d.name ? d.hostname : null].filter(Boolean).join(' · ');
        return h(
          'tr',
          { class: selectedDevice?.id === d.id ? 'selected' : undefined },
          h('td', {}, h('div', { class: 'device-name', text: deviceLabel(d) }), h('div', { class: 'device-meta', text: meta })),
          h('td', { text: ago(d.lastSeen) }),
          h('td', { class: 'num', text: int(d.today.queries) }),
          h('td', { class: 'num', text: d.today.queries ? `${int(d.today.blocked)} (${pct(d.today.blocked, d.today.queries)})` : '0' }),
          h('td', {}, paused ? statusBadge('paused', `Paused until ${clock(d.pausedUntil)}`) : statusBadge('good', 'On')),
          h(
            'td',
            {},
            h(
              'div',
              { class: 'row-actions' },
              paused
                ? h('button', { class: 'button small', type: 'button', text: 'Resume', onclick: () => pauseDevice(d, 0) })
                : h('button', { class: 'button small', type: 'button', text: 'Pause 10 min', onclick: () => pauseDevice(d, 10) }),
              h('button', { class: 'button small', type: 'button', text: 'Log', onclick: () => openLog(d) }),
              h('button', { class: 'button small', type: 'button', text: 'Rename', onclick: () => renameDevice(d) }),
              h('button', { class: 'button small', type: 'button', text: 'Forget', onclick: () => forgetDevice(d) }),
            ),
          ),
        );
      }),
    ),
  );
  if (selectedDevice) await loadLog();
}

async function pauseDevice(d, minutes) {
  await api(`/api/devices/${d.id}`, { method: 'PATCH', body: { pauseMinutes: minutes } });
  toast(minutes ? `${deviceLabel(d)}: ads allowed for ${minutes} minutes. ${CHANGE_NOTE}` : `${deviceLabel(d)}: ad blocking back on.`);
  refresh();
}

async function renameDevice(d) {
  const name = prompt('Name for this device', deviceLabel(d));
  if (name === null) return;
  await api(`/api/devices/${d.id}`, { method: 'PATCH', body: { name: name.trim() || null } });
  if (selectedDevice?.id === d.id) selectedDevice.label = name.trim() || deviceLabel(d);
  refresh();
}

async function forgetDevice(d) {
  if (!confirm(`Forget ${deviceLabel(d)} and delete its log? If it asks again, it comes back as a new device.`)) return;
  await api(`/api/devices/${d.id}`, { method: 'DELETE' });
  if (selectedDevice?.id === d.id) {
    selectedDevice = null;
    $('log-card').hidden = true;
  }
  refresh();
}

function openLog(d) {
  selectedDevice = { id: d.id, label: deviceLabel(d) };
  $('log-card').hidden = false;
  refresh();
  $('log-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

const ACTION_TEXT = {
  blocked: ['bad', 'Blocked'],
  'cname-blocked': ['bad', 'Blocked (alias of a tracker)'],
  cached: ['good', 'From memory'],
  stale: ['good', 'From memory (refreshing)'],
  forwarded: ['good', 'From the internet'],
  local: ['good', 'Local name'],
  failed: ['bad', 'No answer'],
};

async function loadLog() {
  const rows = await api(`/api/devices/${selectedDevice.id}/log?limit=150&filter=${logFilter}`);
  $('log-title').textContent = `Recent questions from ${selectedDevice.label}`;
  $('log-empty').hidden = rows.length > 0;
  $('log').replaceChildren(
    h('thead', {}, h('tr', {}, h('th', { text: 'Time' }), h('th', { text: 'Domain' }), h('th', { text: 'Type' }), h('th', { text: 'Result' }), h('th', { class: 'num', text: 'Time taken' }), h('th', {}))),
    h(
      'tbody',
      {},
      rows.map((r) => {
        const [kind, label] = ACTION_TEXT[r.action] ?? ['good', r.action];
        const isBlocked = r.action === 'blocked' || r.action === 'cname-blocked';
        return h(
          'tr',
          {},
          h('td', { text: new Date(r.ts).toLocaleTimeString() }),
          h('td', { class: 'domain', text: r.name }),
          h('td', { text: r.type }),
          h('td', {}, statusBadge(kind === 'bad' ? 'bad' : 'good', label)),
          h('td', { class: 'num', text: ms(r.ms) }),
          h(
            'td',
            {},
            r.action === 'local' || r.action === 'failed'
              ? null
              : h('button', { class: 'button small', type: 'button', text: isBlocked ? 'Allow' : 'Block', onclick: () => addRule(r.name, isBlocked ? 'allow' : 'block') }),
          ),
        );
      }),
    ),
  );
}

// ---- domain rules -------------------------------------------------------------------

async function loadRules() {
  const rules = await api('/api/rules');
  $('rules-empty').hidden = rules.length > 0;
  $('rules').replaceChildren(
    h('thead', {}, h('tr', {}, h('th', { text: 'Domain' }), h('th', { text: 'Rule' }), h('th', { text: 'Added' }), h('th', {}))),
    h(
      'tbody',
      {},
      rules.map((r) =>
        h(
          'tr',
          {},
          h('td', { class: 'domain', text: r.domain }),
          h('td', {}, statusBadge(r.kind === 'allow' ? 'good' : 'bad', r.kind === 'allow' ? 'Always allowed' : 'Always blocked')),
          h('td', { text: ago(r.createdAt) }),
          h('td', {}, h('div', { class: 'row-actions' }, h('button', { class: 'button small', type: 'button', text: 'Remove', onclick: () => removeRule(r.domain) }))),
        ),
      ),
    ),
  );
}

async function addRule(domain, kind) {
  try {
    const rule = await api('/api/rules', { method: 'POST', body: { domain, kind } });
    toast(`${kind === 'allow' ? 'Allowed' : 'Blocked'} ${rule.domain}. ${CHANGE_NOTE}`);
    $('rule-error').textContent = '';
    refresh();
    return true;
  } catch (error) {
    $('rule-error').textContent = error.message;
    toast(error.message);
    return false;
  }
}

async function removeRule(domain) {
  await api(`/api/rules/${encodeURIComponent(domain)}`, { method: 'DELETE' });
  toast(`Removed the rule for ${domain}.`);
  refresh();
}

// ---- stop ---------------------------------------------------------------------------

async function openStopDialog() {
  const box = $('stop-pointing');
  box.replaceChildren();
  try {
    const devices = await api('/api/still-pointing');
    if (devices.length) {
      box.append(
        h('p', { text: 'These devices used the blocker in the last 30 minutes. Set their DNS back to Automatic, or they lose internet:' }),
        h('ul', {}, devices.map((d) => h('li', { text: `${deviceLabel(d)} (${d.ip})` }))),
      );
    }
  } catch {
    // the list is only a reminder
  }
  $('stop-clear').checked = false;
  $('stop-dialog').showModal();
}

async function stopBlocker() {
  try {
    await api('/api/stop', { method: 'POST', body: { clearLogs: $('stop-clear').checked } });
  } catch (error) {
    toast(`Could not stop: ${error.message}`);
    return;
  }
  stopped = true;
  clearTimeout(refreshTimer);
  document.body.replaceChildren(
    h(
      'div',
      { class: 'stopped' },
      h('h1', { text: 'The blocker is stopping' }),
      h('p', { class: 'sub', text: "This laptop's DNS is being put back (Windows may ask for permission). See the terminal for details. You can close this tab." }),
    ),
  );
}

// ---- refresh loop ---------------------------------------------------------------------

async function refresh() {
  if (stopped) return;
  clearTimeout(refreshTimer);
  const section = $(`tab-${activeTab}`);
  section.classList.add('stale'); // keep the old numbers visible while loading
  try {
    if (activeTab === 'overview') await loadOverview();
    else if (activeTab === 'devices') await loadDevices();
    else await loadRules();
    if (!lastOverview) await loadOverview().catch(() => {});
    $('offline').hidden = true;
  } catch (error) {
    $('offline').hidden = !(error instanceof TypeError); // TypeError = the server is gone
    if (!(error instanceof TypeError)) toast(error.message);
  } finally {
    section.classList.remove('stale');
    if (!stopped) refreshTimer = setTimeout(refresh, document.hidden ? REFRESH_MS * 5 : REFRESH_MS);
  }
}

// ---- wiring -------------------------------------------------------------------------

for (const button of document.querySelectorAll('[role=tab]')) {
  button.addEventListener('click', () => showTab(button.dataset.tab));
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const tabs = [...document.querySelectorAll('[role=tab]')];
    const next = tabs[(tabs.indexOf(button) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    next.focus();
    showTab(next.dataset.tab);
  });
}

for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => {
    logFilter = button.dataset.filter;
    for (const b of document.querySelectorAll('[data-filter]')) b.setAttribute('aria-pressed', String(b === button));
    refresh();
  });
}

$('rule-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (await addRule($('rule-domain').value, $('rule-kind').value)) $('rule-domain').value = '';
});

$('clear-cache').addEventListener('click', async () => {
  await api('/api/cache/clear', { method: 'POST' });
  toast('DNS cache cleared.');
});

$('clear-logs').addEventListener('click', async () => {
  if (!confirm('Delete all logged questions? The hourly totals stay.')) return;
  const { deleted } = await api('/api/logs/clear', { method: 'POST' });
  toast(`Deleted ${int(deleted)} log entries.`);
  refresh();
});

$('stop').addEventListener('click', openStopDialog);
$('stop-dialog').addEventListener('close', () => {
  if ($('stop-dialog').returnValue === 'stop') stopBlocker();
});

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => lastOverview && activeTab === 'overview' && renderChart(lastOverview.hourly), 150);
});
document.addEventListener('visibilitychange', () => !document.hidden && refresh());

showTab(['overview', 'devices', 'domains'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'overview');
