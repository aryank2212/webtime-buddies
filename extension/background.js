import { getHandle, hasAccess, verifyFolder, applyUpdate } from './updater.js';

const DEFAULT_SERVER = 'wss://webtime.redclove.space';
const GITHUB_MANIFEST_URL = 'https://raw.githubusercontent.com/aryank2212/webtime-buddies/main/extension/manifest.json';
const GITHUB_ZIP_URL = 'https://raw.githubusercontent.com/aryank2212/webtime-buddies/main/dist/webtime-buddies.zip';
const REPORT_ALARM = 'wtb-report';
const UPDATE_ALARM = 'wtb-update';
const IDLE_THRESHOLD_SEC = 60;
const MAX_TICK_MS = 5 * 60 * 1000;
const PING_MS = 25 * 1000;
const MIN_VISIT_MS = 3000;

let ws = null;
let wsReady = false;
let reconnectTimer = null;
let pingTimer = null;
let lastSig = '';
let msgLock = Promise.resolve();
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
    'userId', 'name', 'roomCode', 'studying', 'studySince', 'sessionMs', 'counting', 'lastDomain',
    'tickAt', 'pendingMs', 'pendingSites', 'pendingVisits', 'openVisit', 'localTotals', 'localVisits', 'localSessions',
    'clockOffset',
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
  data.counting = !!data.counting;
  data.pendingSites = data.pendingSites || {};
  data.pendingVisits = data.pendingVisits || [];
  data.localVisits = data.localVisits || {};
  data.localSessions = data.localSessions || {};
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

// Returns whether the person is really at the browser right now.
async function readActivity(popupOpen = false) {
  const idleState = await new Promise(resolve => chrome.idle.queryState(IDLE_THRESHOLD_SEC, resolve));
  let focused = popupOpen; // While our popup is open the user is in the browser, though Chrome reports it unfocused.
  if (!focused) {
    try {
      const win = await chrome.windows.getLastFocused();
      focused = !!(win && win.focused);
    } catch {}
  }
  return { active: focused && idleState === 'active', idle: idleState !== 'active' };
}

function pruneDays(bag, keep = 14) {
  const keys = Object.keys(bag).sort();
  while (keys.length > keep) delete bag[keys.shift()];
}

// Finishes the page visit that is currently open and queues it for sync and local history.
function closeVisit(patch, state) {
  const open = patch.openVisit !== undefined ? patch.openVisit : state.openVisit;
  if (open && open.ms >= MIN_VISIT_MS) {
    patch.pendingVisits = (patch.pendingVisits || state.pendingVisits).concat(open).slice(-60);
    const visits = patch.localVisits || state.localVisits;
    const day = todayKey(open.t);
    visits[day] = (visits[day] || []).concat(open).slice(-300);
    pruneDays(visits);
    patch.localVisits = visits;
  }
  patch.openVisit = null;
}

// Time only counts while a study session is running and the person is active in the browser.
// Serialized so alarms, events and the popup can't count the same interval twice.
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
    const before = state.lastDomain == null ? null : state.lastDomain;
    await refreshCurrentTab();
    const domain = current.incognito ? '' : current.domain;
    const act = await readActivity(popupOpen);
    counting = act.active;
    // If we were counting during the interval, it counts, even when the person has just left.
    let credit = 0;
    if (state.counting && elapsed > 0) {
      credit = counting ? elapsed : Math.max(0, elapsed - (act.idle ? IDLE_THRESHOLD_SEC * 1000 : 0));
    }
    const creditDomain = before == null ? domain : before;
    if (credit > 0) {
      const totals = state.localTotals;
      addToTotals(totals, creditDomain, credit);
      patch.localTotals = totals;
      patch.sessionMs = state.sessionMs + credit;
      patch.pendingMs = state.pendingMs + credit;
      if (creditDomain) {
        patch.pendingSites = { ...state.pendingSites, [creditDomain]: (state.pendingSites[creditDomain] || 0) + credit };
        const open = state.openVisit;
        patch.openVisit = open && open.d === creditDomain ? { ...open, ms: open.ms + credit } : { d: creditDomain, t: now - credit, ms: credit };
        if (open && open.d !== creditDomain) {
          closeVisit(patch, state);
          patch.openVisit = { d: creditDomain, t: now - credit, ms: credit };
        }
      }
    }
    if (!counting || domain !== creditDomain) {
      const merged = { ...state, ...patch };
      closeVisit(patch, merged);
    }
    patch.lastDomain = domain;
    patch.counting = counting;
  }
  await chrome.storage.local.set(patch);
  return counting;
}

async function noteClock(serverTime) {
  if (!serverTime) return;
  const offset = serverTime - Date.now();
  const { clockOffset } = await chrome.storage.local.get('clockOffset');
  if (clockOffset === undefined || Math.abs(clockOffset - offset) > 750) await chrome.storage.local.set({ clockOffset: offset });
}

async function handleServerMessage(event) {
  let msg;
  try {
    msg = JSON.parse(event.data);
  } catch {
    return;
  }
  if (msg.type === 'pong') {
    await noteClock(msg.t);
    return;
  }
  if (msg.type === 'joined' || msg.type === 'room_state') {
    await noteClock(msg.room && msg.room.serverTime);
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
    return;
  }
  if (msg.type === 'member') {
    // A single buddy changed: patch just that entry instead of re-sending the whole room.
    await noteClock(msg.serverTime);
    const { lastRoomState: room } = await chrome.storage.local.get('lastRoomState');
    if (!room) return;
    const members = (room.members || []).slice();
    const idx = members.findIndex(m => m.id === msg.member.id);
    if (idx >= 0) members[idx] = msg.member; else members.push(msg.member);
    await chrome.storage.local.set({ lastRoomState: { ...room, members }, lastSyncAt: Date.now(), lastError: null });
    return;
  }
  if (msg.type === 'history') {
    const { histories = {} } = await chrome.storage.local.get('histories');
    histories[msg.userId] = { ...msg, receivedAt: Date.now() };
    await chrome.storage.local.set({ histories });
    return;
  }
  if (msg.type === 'message') await showIncomingMessage(msg);
  if (msg.type === 'error') await chrome.storage.local.set({ lastError: msg.message });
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
    lastSig = '';
    syncPresence(true).catch(() => {});
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
    }, PING_MS);
  };

  ws.onmessage = event => {
    msgLock = msgLock.then(() => handleServerMessage(event)).catch(() => {});
  };

  ws.onclose = () => {
    clearInterval(pingTimer);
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

// Buddies see whether you're studying, your counted time, and the sites you visit while studying.
// Never the full URL, the page title, or anything from a private window. Outside a study session
// nothing at all is sent about what you do.
// Sent only when something changes (start, stop, pause, resume, new site) and as a one-minute flush.
async function syncPresence(force = false, session = null) {
  const state = await getState();
  if (!state.roomCode) return;
  if (!wsReady || !ws || ws.readyState !== WebSocket.OPEN) {
    connectWS();
    return;
  }
  const domain = state.studying && !current.incognito ? (state.lastDomain || '') : '';
  const sig = `${state.studying}|${state.counting}|${domain}`;
  const hasData = state.pendingMs > 0 || state.pendingVisits.length > 0 || session;
  if (!force && sig === lastSig && !hasData) return;
  try {
    ws.send(JSON.stringify({
      type: 'presence',
      date: todayKey(),
      studying: state.studying,
      counting: state.studying && state.counting,
      domain,
      browser: state.studying ? current.browser : '',
      since: state.studying ? (state.studySince || Date.now()) : Date.now(),
      deltaMs: state.pendingMs,
      sites: state.pendingSites,
      visits: state.pendingVisits,
      session
    }));
    lastSig = sig;
    await chrome.storage.local.set({ pendingMs: 0, pendingSites: {}, pendingVisits: [] });
  } catch {}
}

// Called by browser events: credit the time up to now, then tell buddies if anything changed.
async function onActivityEvent() {
  await tick();
  await syncPresence(false);
}

async function setStudying(on) {
  const state = await getState();
  if (on === state.studying) return;
  const now = Date.now();
  if (on) {
    await refreshCurrentTab();
    await chrome.storage.local.set({
      studying: true, studySince: now, sessionMs: 0, tickAt: now, counting: true,
      lastDomain: current.incognito ? '' : current.domain,
      pendingMs: 0, pendingSites: {}, pendingVisits: [], openVisit: null
    });
    await syncPresence(true);
  } else {
    await tick(true); // credit the last stretch before stopping
    const fresh = await getState();
    const patch = {};
    closeVisit(patch, fresh);
    const session = fresh.sessionMs > 0 ? { start: fresh.studySince || now, end: now, ms: fresh.sessionMs } : null;
    const sessions = fresh.localSessions;
    if (session) {
      const day = todayKey(session.start);
      sessions[day] = (sessions[day] || []).concat(session).slice(-50);
      pruneDays(sessions);
    }
    await chrome.storage.local.set({ ...patch, localSessions: sessions });
    await chrome.storage.local.set({ studying: false, counting: false, studySince: null, lastDomain: null, tickAt: now });
    await syncPresence(true, session);
  }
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
          clockOffset: state.clockOffset || 0,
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
    case 'get_history': {
      const state = await getState();
      const date = msg.date || todayKey();
      if (!msg.userId || msg.userId === state.userId) {
        const totals = state.localTotals[date] || { totalMs: 0, domains: {} };
        const visits = (state.localVisits[date] || []).slice(-200);
        const open = date === todayKey() && state.openVisit && state.studying ? [state.openVisit] : [];
        const days = Array.from(new Set([...Object.keys(state.localTotals), ...Object.keys(state.localVisits)])).sort().reverse().slice(0, 14);
        return {
          ok: true,
          history: {
            userId: state.userId, date, days, totalMs: totals.totalMs,
            sites: Object.entries(totals.domains).map(([d, ms]) => ({ d, ms })).sort((a, b) => b.ms - a.ms),
            timeline: visits.concat(open), sessions: state.localSessions[date] || []
          }
        };
      }
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'history_request', userId: msg.userId, date }));
        return { ok: true, pending: true };
      }
      return { ok: false, error: 'Not connected' };
    }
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
      await tick(true);
      await syncPresence(true);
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

// Everything below is event-driven: time is credited and buddies are told the moment something changes.
chrome.windows.onFocusChanged.addListener(() => { onActivityEvent().catch(() => {}); });
chrome.tabs.onActivated.addListener(() => { onActivityEvent().catch(() => {}); });
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (tab.active && changeInfo.url && !tab.incognito) onActivityEvent().catch(() => {});
});
chrome.idle.setDetectionInterval(IDLE_THRESHOLD_SEC);
chrome.idle.onStateChanged.addListener(() => { onActivityEvent().catch(() => {}); });

chrome.alarms.create(REPORT_ALARM, { periodInMinutes: 1 });
chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 360 });
chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name === REPORT_ALARM) {
    // Safety net: flush counted time and reconnect if the connection dropped.
    await tick();
    await syncPresence(false);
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
