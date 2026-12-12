/**
 * The popup (frontend). It keeps no state of its own: it asks the background for the
 * current numbers, shows them, and sends the user's clicks back as messages.
 */
const $ = (id) => document.getElementById(id);
const send = (message) => chrome.runtime.sendMessage(message);
const formatNumber = (n) => n.toLocaleString();

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
let state = null;

async function render() {
  state = await send({ type: 'popup:get-state', tabId: tab?.id ?? -1 });
  if (!state || state.error) return;

  $('enabled').checked = state.enabled;
  $('total').textContent = `${formatNumber(state.totalBlocked)} blocked in total`;

  const active = state.canFilter && state.enabled && !state.paused;
  $('site').textContent = state.canFilter ? state.site : 'This page';
  $('status').textContent = !state.canFilter
    ? 'Browser pages can’t be filtered.'
    : !state.enabled
      ? 'Blocking is off everywhere.'
      : state.paused
        ? 'Paused on this site.'
        : 'Blocking ads and trackers.';
  $('status').classList.toggle('on', active);

  $('count').textContent = formatNumber(state.blockedOnPage);
  $('counter').classList.toggle('inactive', !active);

  const pause = $('pause');
  pause.disabled = !state.canFilter || !state.enabled;
  pause.textContent = state.paused ? 'Resume on this site' : 'Pause on this site';
  pause.classList.toggle('primary', state.paused);

  $('top').hidden = state.topHosts.length === 0;
  $('top-list').replaceChildren(
    ...state.topHosts.map(([host, n]) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'host';
      name.textContent = host;
      name.title = host;
      const count = document.createElement('span');
      count.className = 'n';
      count.textContent = formatNumber(n);
      li.append(name, count);
      return li;
    }),
  );
}

$('enabled').addEventListener('change', async (event) => {
  await send({ type: 'settings:set-enabled', enabled: event.target.checked });
  await reloadTabAndRender();
});

$('pause').addEventListener('click', async () => {
  await send({ type: 'settings:set-site-paused', site: state.site, paused: !state.paused });
  await reloadTabAndRender();
});

$('open-options').addEventListener('click', (event) => {
  event.preventDefault();
  chrome.runtime.openOptionsPage();
});

/** The page has to reload for a change to take effect on it. */
async function reloadTabAndRender() {
  if (state?.canFilter && tab) await chrome.tabs.reload(tab.id);
  await render();
}

// Live updates: the background writes counts to storage, so re-render when they change.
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
