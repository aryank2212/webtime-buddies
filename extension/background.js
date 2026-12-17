import { getHandle, hasAccess, verifyFolder, applyUpdate } from './updater.js';

const DEFAULT_SERVER = 'wss://webtime.redclove.space';
const GITHUB_MANIFEST_URL = 'https://raw.githubusercontent.com/aryank2212/webtime-buddies/main/extension/manifest.json';
const GITHUB_ZIP_URL = 'https://raw.githubusercontent.com/aryank2212/webtime-buddies/main/dist/webtime-buddies.zip';
const REPORT_ALARM = 'wtb-report';
const UPDATE_ALARM = 'wtb-update';
const IDLE_THRESHOLD_SEC = 60;
const MAX_TICK_MS = 90 * 1000;

let ws = null;
let wsReady = false;
let reconnectTimer = null;
let current = {
  url: '',
  title: '',
  domain: '',
  browser: detectBrowser(),
  incognito: false,
  since: Date.now()
};
let tickLock = Promise.resolve();

function detectBrowser() {
  const ua = navigator.userAgent || '';
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const brandStr = brands.map(b => b.brand).join(' ');
  if (brandStr.includes('Brave') || navigator.brave) return 'Brave';
  if (brandStr.includes('Opera') || ua.includes('OPR/')) return 'Opera';
  if (brandStr.includes('Vivaldi') || ua.includes('Vivaldi')) return 'Vivaldi';
  if (brandStr.includes('Microsoft Edge') || ua.includes('Edg/')) return 'Edge';
  if (brandStr.includes('Google Chrome') || ua.includes('Chrome/')) return 'Chrome';
  if (ua.includes('Firefox/')) return 'Firefox';
  if (ua.includes('Safari/') && !ua.includes('Chrome/')) return 'Safari';
  return 'Browser';
}

function domainFromUrl(url) {
  try {
    const u = new URL(url);
    // Only real websites count; chrome://, file://, extension pages etc. are ignored.
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname;
    return '';
  } catch {
    return '';
  }
}

async function getState() {
  const data = await chrome.storage.local.get([
    'userId', 'name', 'roomCode', 'studying', 'studySince', 'sessionMs', 'shareActivity',
    'tickAt', 'pendingMs', 'pendingDomain', 'localTotals',
    'starsSeen', 'updateAvailable', 'lastUpdateCheck', 'updateError',
    'lastRoomState', 'lastSyncAt', 'lastError'
  ]);
  if (!data.userId) {
    data.userId = crypto.randomUUID();
    await chrome.storage.local.set({ userId: data.userId });
  }
  data.studying = !!data.studying;
  data.sessionMs = data.sessionMs || 0;
  data.pendingMs = data.pendingMs || 0;
  if (data.shareActivity === undefined) data.shareActivity = true;
  if (!data.name) data.name = 'Me';
  if (!data.localTotals) data.localTotals = {};
  if (!data.roomCode) data.roomCode = '';
  return data;
}

function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addToTotals(totals, domain, ms) {
  const date = todayKey();
  totals[date] = totals[date] || { totalMs: 0, domains: {} };
  totals[date].totalMs += ms;
  if (domain) totals[date].domains[domain] = (totals[date].domains[domain] || 0) + ms;
  const keys = Object.keys(totals).sort();
  while (keys.length > 30) delete totals[keys.shift()];
}

async function refreshCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) return;
    current.incognito = !!tab.incognito;
    // Private windows are never recorded or shared, not even their address.
    current.url = current.incognito ? '' : (tab.url || '');
    current.title = current.incognito ? '' : (tab.title || '');
    current.domain = current.incognito ? '' : domainFromUrl(current.url);
    current.browser = detectBrowser();
  } catch {}
}

async function isUserActive(popupOpen = false) {
  // While our popup is open the user is clearly in the browser, but Chrome reports the window as unfocused.
  if (!popupOpen) {
    try {
      const win = await chrome.windows.getLastFocused();
      if (!win || !win.focused) return false;
    } catch {
      return false;
    }
  }
  const idleState = await new Promise(resolve => chrome.idle.queryState(IDLE_THRESHOLD_SEC, resolve));
  return idleState === 'active';
}

// Time only counts while a study session is running, the browser is focused and the user isn't idle.
// Serialized so the alarm and the popup can't count the same interval twice.
function tick(popupOpen = false) {
  const run = tickLock.then(() => tickNow(popupOpen));
  tickLock = run.catch(() => {});
  return run;
}

async function tickNow(popupOpen) {
  const state = await getState();
  const now = Date.now();
  const elapsed = Math.min(Math.max(now - (state.tickAt || now), 0), MAX_TICK_MS);
  const patch = { tickAt: now };
  let counting = false;
  if (state.studying) {
    await refreshCurrentTab();
    counting = await isUserActive(popupOpen);
    if (counting && elapsed > 0) {
      const totals = state.localTotals || {};
      addToTotals(totals, current.domain, elapsed);
      patch.localTotals = totals;
      patch.sessionMs = state.sessionMs + elapsed;
      patch.pendingMs = state.pendingMs + elapsed;
      patch.pendingDomain = shareDomain(state) ? current.domain : '';
    }
  }
  await chrome.storage.local.set(patch);
  return counting;
}

function shareDomain(state) {
  return state.studying && state.shareActivity && !current.incognito;
}

async function connectWS() {
  const state = await getState();
  if (!state.roomCode) {
    disconnectWS();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    ws = new WebSocket(DEFAULT_SERVER);
  } catch {
    scheduleReconnect();
    return;
  }

  ws.onopen = async () => {
    wsReady = true;
    const s = await getState();
    ws.send(JSON.stringify({
      type: 'join',
      roomCode: s.roomCode,
      userId: s.userId,
      name: s.name || 'Me',
      version: chrome.runtime.getManifest().version
    }));
    sendActivity(true).catch(() => {});
  };

  ws.onmessage = async event => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === 'pong') {
      await chrome.storage.local.set({ lastError: null });
    }
    if (msg.type === 'joined' || msg.type === 'room_state') {
      await chrome.storage.local.set({ lastRoomState: msg.room, lastSyncAt: Date.now(), lastError: null });
      const s = await getState();
      const me = (msg.room.members || []).find(m => m.id === s.userId);
      if (me) {
        const seen = s.starsSeen || 0;
        if ((me.stars || 0) > seen) {
          await chrome.storage.local.set({ starsSeen: me.stars || 0 });
          if (seen > 0) {
            chrome.notifications.create({
              type: 'basic',
              iconUrl: 'icons/icon128.png',
              title: 'Star earned',
              message: `You now have ${me.stars} star(s).`
            });
          }
        }
      }
    }
    if (msg.type === 'message') await showIncomingMessage(msg);
    if (msg.type === 'error') await chrome.storage.local.set({ lastError: msg.message });
  };

  ws.onclose = () => {
    wsReady = false;
    ws = null;
    chrome.storage.local.set({ lastError: 'Connection closed; retrying' }).catch(() => {});
    scheduleReconnect();
  };
  ws.onerror = () => {
    wsReady = false;
    chrome.storage.local.set({ lastError: 'Could not reach the sync server' }).catch(() => {});
  };
}

function disconnectWS() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    try {
      ws.close();
    } catch {}
    ws = null;
  }
  wsReady = false;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    const state = await getState();
    if (state.roomCode) connectWS();
  }, 5000);
}

// Buddies only ever see: whether you're studying, your counted time, and (if you allow it) the site's domain.
// Never the full URL, the page title, or anything from a private window.
async function sendActivity(force = false) {
  const state = await getState();
  if (!state.roomCode) return;
  if (!wsReady || !ws || ws.readyState !== WebSocket.OPEN) {
    connectWS();
    if (!force) return;
  }
  if (!wsReady || !ws || ws.readyState !== WebSocket.OPEN) return;
  const deltaMs = state.pendingMs;
  if (deltaMs <= 0 && !force) return;
  const sharing = shareDomain(state) && !!current.domain;
  try {
    ws.send(JSON.stringify({
      type: 'activity',
      date: todayKey(),
      deltaMs,
      studying: state.studying,
      current: {
        url: '',
        title: '',
        domain: sharing ? current.domain : '',
        browser: sharing ? current.browser : '',
        incognito: false,
        since: state.studying ? (state.studySince || Date.now()) : Date.now()
      }
    }));
    await chrome.storage.local.set({ pendingMs: 0, pendingDomain: '' });
  } catch {}
}

async function setStudying(on) {
  const state = await getState();
  if (on === state.studying) return;
  if (on) {
    await chrome.storage.local.set({ studying: true, studySince: Date.now(), sessionMs: 0, tickAt: Date.now(), pendingMs: 0 });
  } else {
    await tick(); // flush the last stretch before stopping
    await chrome.storage.local.set({ studying: false, studySince: null, tickAt: Date.now() });
  }
  await refreshCurrentTab();
  await sendActivity(true);
}

function isNewerThanInstalled(info) {
  return !!info && compareVersions(info.version, chrome.runtime.getManifest().version) > 0;
}

async function showIncomingMessage(msg) {
  const from = String(msg.fromName || 'A buddy').slice(0, 40);
  const text = String(msg.text || '').slice(0, 300);
  await chrome.storage.local.set({ incomingMessage: { from, text, at: Date.now() } });
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: `Message from ${from}`,
    message: text,
    requireInteraction: true
  });
  playMessageSound().catch(() => {});
  chrome.windows.create({ url: 'message.html', type: 'popup', width: 360, height: 220, focused: true }).catch(() => {});
}

async function playMessageSound() {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play a sound when a buddy sends a message'
    });
  }
  await chrome.runtime.sendMessage({ type: 'play-sound', src: 'sounds/message.mp4' });
}

function compareVersions(a, b) {
  const parse = v => String(v || '0').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const d = (left[i] || 0) - (right[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

async function checkForUpdate(notify = true) {
  try {
    const res = await fetch(`${GITHUB_MANIFEST_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
    const latest = (await res.json()).version;
    const available = compareVersions(latest, chrome.runtime.getManifest().version) > 0;
    const info = available
      ? { version: latest, url: GITHUB_ZIP_URL, filename: `webtime-buddies-${latest}.zip` }
      : null;
    const { updateAvailable: previous } = await chrome.storage.local.get('updateAvailable');
    await chrome.storage.local.set({ updateAvailable: info, updateError: null, lastUpdateCheck: Date.now() });
    if (info) {
      // Already set up? Then just update without bothering anyone.
      const result = await selfUpdate();
      if (result.ok) return info;
    }
    if (info && notify && (!previous || previous.version !== info.version)) {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: 'Update available',
        message: `Webtime Buddies ${latest} is ready. Open the popup and tap Update now.`
      });
    }
    return info;
  } catch {
    // Offline or GitHub unreachable: keep whatever we last knew.
    return null;
  }
}

// Installs the newest GitHub version into the extension's own folder and reloads.
// Returns { needSetup } when the user still has to choose the folder or grant access (needs a click).
async function selfUpdate() {
  try {
    const handle = await getHandle();
    if (!handle) return { ok: false, needSetup: 'folder' };
    if (!(await hasAccess(handle))) return { ok: false, needSetup: 'permission' };
    await verifyFolder(handle, chrome.runtime.getManifest().name);
    const version = await applyUpdate(handle, chrome.runtime.getManifest().version);
    await chrome.storage.local.set({ updateAvailable: null, updateError: null, justUpdated: version });
    setTimeout(() => chrome.runtime.reload(), 300);
    return { ok: true, version };
  } catch (err) {
    await chrome.storage.local.set({ updateError: String(err && err.message || err) });
    return { ok: false, error: String(err && err.message || err) };
  }
}

async function downloadUpdate() {
  const state = await getState();
  const info = state.updateAvailable;
  if (!info || !info.url) return { ok: false, error: 'No update available' };
  try {
    const downloadId = await chrome.downloads.download({
      url: `${info.url}?t=${Date.now()}`,
      filename: info.filename || 'webtime-buddies-update.zip',
      conflictAction: 'uniquify',
      saveAs: false
    });
    await chrome.storage.local.set({ updateDownloadId: downloadId, updateError: null });
    const done = await new Promise(resolve => {
      const timer = setTimeout(() => {
        chrome.downloads.onChanged.removeListener(listener);
        resolve({ ok: false, error: 'Download did not finish' });
      }, 15000);
      const listener = delta => {
        if (delta.id !== downloadId || !delta.state) return;
        if (delta.state.current === 'complete') {
          clearTimeout(timer);
          chrome.downloads.onChanged.removeListener(listener);
          resolve({ ok: true, downloadId });
        } else if (delta.state.current === 'interrupted') {
          clearTimeout(timer);
          chrome.downloads.onChanged.removeListener(listener);
          resolve({ ok: false, error: delta.error && delta.error.current || 'Download interrupted' });
        }
      };
      chrome.downloads.onChanged.addListener(listener);
    });
    if (done.ok) {
      await chrome.storage.local.set({ updateAvailable: null });
      chrome.downloads.show(downloadId).catch(() => {});
      chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: 'Update downloaded',
        message: 'Drag the ZIP onto chrome://extensions to install.'
      });
    } else {
      await chrome.storage.local.set({ updateError: done.error });
    }
    return done;
  } catch (err) {
    await chrome.storage.local.set({ updateError: String(err) });
    return { ok: false, error: String(err) };
  }
}

async function handleMessage(msg) {
  switch (msg.type) {
    case 'get_status': {
      const counting = await tick(true);
      const state = await getState();
      await refreshCurrentTab();
      if (state.roomCode && (!ws || ws.readyState !== WebSocket.OPEN)) connectWS();
      return {
        ok: true,
        state: {
          userId: state.userId,
          name: state.name,
          roomCode: state.roomCode,
          serverUrl: DEFAULT_SERVER,
          studying: state.studying,
          studySince: state.studySince || null,
          sessionMs: state.sessionMs,
          counting,
          tickAt: state.tickAt || Date.now(),
          shareActivity: state.shareActivity,
          localTotals: state.localTotals,
          lastRoomState: state.lastRoomState || null,
          lastSyncAt: state.lastSyncAt || null,
          lastError: state.lastError || null,
          updateAvailable: isNewerThanInstalled(state.updateAvailable) ? state.updateAvailable : null,
          updateError: state.updateError || null,
          current,
          wsReady
        }
      };
    }
    case 'save_settings': {
      const patch = {};
      if (typeof msg.name === 'string') patch.name = msg.name.slice(0, 40) || 'Me';
      if (typeof msg.roomCode === 'string') patch.roomCode = msg.roomCode.trim().toUpperCase().slice(0, 20);
      await chrome.storage.local.set(patch);
      disconnectWS();
      await connectWS();
      const s = await getState();
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'set_name', name: s.name }));
      }
      return { ok: true };
    }
    case 'start_study':
      await setStudying(true);
      return { ok: true };
    case 'stop_study':
      await setStudying(false);
      return { ok: true };
    case 'set_share':
      await chrome.storage.local.set({ shareActivity: !!msg.value });
      await sendActivity(true);
      return { ok: true };
    case 'connect':
      await connectWS();
      return { ok: true };
    case 'disconnect':
      disconnectWS();
      return { ok: true };
    case 'add_treat':
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'add_treat',
          from: msg.from,
          fromName: msg.fromName,
          to: msg.to,
          toName: msg.toName,
          amount: msg.amount,
          currency: msg.currency,
          note: msg.note
        }));
        return { ok: true };
      }
      return { ok: false, error: 'Not connected' };
    case 'update_treat':
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'update_treat', treatId: msg.treatId, status: msg.status, note: msg.note }));
        return { ok: true };
      }
      return { ok: false, error: 'Not connected' };
    case 'delete_treat':
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'delete_treat', treatId: msg.treatId }));
        return { ok: true };
      }
      return { ok: false, error: 'Not connected' };
    case 'send_message':
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'message', to: msg.to, text: String(msg.text || '').slice(0, 300) }));
        return { ok: true };
      }
      return { ok: false, error: 'Not connected' };
    case 'sync_now':
      await tick();
      await sendActivity(true);
      return { ok: true };
    case 'check_update':
      return { ok: true, info: await checkForUpdate(!msg.silent) };
    case 'apply_update':
      return await selfUpdate();
    case 'download_update':
      return await downloadUpdate();
    default:
      return { ok: false, error: 'Unknown message' };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg).then(sendResponse).catch(err => sendResponse({ ok: false, error: String(err) }));
  return true;
});

chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) refreshCurrentTab().then(() => { current.since = Date.now(); });
});

chrome.tabs.onActivated.addListener(() => {
  refreshCurrentTab().then(() => { current.since = Date.now(); });
});
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.url || changeInfo.title)) {
    if (tab.incognito) return;
    if (changeInfo.url) {
      current.url = changeInfo.url;
      current.domain = domainFromUrl(changeInfo.url);
      current.since = Date.now();
    }
    if (changeInfo.title) current.title = changeInfo.title;
  }
});

chrome.alarms.create(REPORT_ALARM, { periodInMinutes: 1 });
chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 360 });
chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name === REPORT_ALARM) {
    await tick();
    await sendActivity(false);
    if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'ping' }));
    }
  }
  if (alarm.name === UPDATE_ALARM) await checkForUpdate(true);
});

async function announceUpdate() {
  const { justUpdated } = await chrome.storage.local.get('justUpdated');
  if (!justUpdated) return;
  await chrome.storage.local.remove('justUpdated');
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'Updated',
    message: `Webtime Buddies is now ${chrome.runtime.getManifest().version}.`
  });
}

async function init() {
  await getState();
  announceUpdate();
  await refreshCurrentTab();
  connectWS();
  checkForUpdate(false);
}

// A study session never carries over a browser restart.
chrome.runtime.onStartup.addListener(async () => {
  await chrome.storage.local.set({ studying: false, studySince: null, pendingMs: 0 });
  init();
});
chrome.runtime.onInstalled.addListener(init);
init();
