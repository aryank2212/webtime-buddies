// Webtime Buddies - background service worker (MV3)
// Tracks active tab time, detects browser, syncs with room server via WebSocket.

const DEFAULT_SERVER = 'ws://localhost:8787';
const REPORT_ALARM = 'wtb-report';
const REPORT_INTERVAL_MIN = 1; // 1 minute (Chrome enforces min 1 min for alarms); we also report on tab/focus events
const IDLE_THRESHOLD_SEC = 60; // consider idle after 60s

let ws = null;
let wsReady = false;
let reconnectTimer = null;
let current = {
  url: '',
  title: '',
  domain: '',
  browser: detectBrowser(),
  incognito: false,
  since: Date.now(),
  windowFocused: true
};
let lastTick = Date.now();
let pendingMs = 0;
let pendingDomain = '';

function detectBrowser() {
  // Works in extension context via userAgent/brands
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
  return 'Unknown';
}

function domainFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname;
    if (u.protocol) return u.protocol.replace(':', '');
    return '';
  } catch {
    return '';
  }
}

async function getState() {
  const data = await chrome.storage.local.get([
    'userId', 'name', 'roomCode', 'serverUrl', 'trackingEnabled', 'localTotals', 'starsSeen'
  ]);
  if (!data.userId) {
    data.userId = crypto.randomUUID();
    await chrome.storage.local.set({ userId: data.userId });
  }
  if (data.trackingEnabled === undefined) data.trackingEnabled = true;
  if (!data.serverUrl) data.serverUrl = DEFAULT_SERVER;
  if (!data.name) data.name = 'Me';
  if (!data.localTotals) data.localTotals = {};
  if (!data.roomCode) data.roomCode = '';
  return data;
}

function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function addLocalTime(domain, ms) {
  if (ms <= 0) return;
  const state = await getState();
  const date = todayKey();
  const totals = state.localTotals || {};
  totals[date] = totals[date] || { totalMs: 0, domains: {} };
  totals[date].totalMs += ms;
  if (domain) {
    totals[date].domains[domain] = (totals[date].domains[domain] || 0) + ms;
  }
  // keep only last 30 days
  const keys = Object.keys(totals).sort();
  while (keys.length > 30) {
    const k = keys.shift();
    delete totals[k];
  }
  await chrome.storage.local.set({ localTotals: totals });
}

async function refreshCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) return;
    const url = tab.url || '';
    current.url = url;
    current.title = tab.title || '';
    current.domain = domainFromUrl(url);
    current.incognito = !!tab.incognito;
    current.browser = detectBrowser();
    // if domain changed, reset the since marker
  } catch (e) {
    // ignore
  }
}

async function tick() {
  const state = await getState();
  const now = Date.now();
  const elapsed = now - lastTick;
  lastTick = now;

  if (!state.trackingEnabled) return;

  // Only count time if window is focused and user is active
  const idleState = await new Promise(resolve => chrome.idle.queryState(IDLE_THRESHOLD_SEC, resolve));
  const isActive = current.windowFocused && idleState === 'active';

  await refreshCurrentTab();

  if (isActive && current.domain) {
    pendingMs += elapsed;
    pendingDomain = current.domain;
    await addLocalTime(current.domain, elapsed);
  }
}

async function connectWS() {
  const state = await getState();
  if (!state.roomCode || !state.serverUrl) {
    disconnectWS();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  try {
    ws = new WebSocket(state.serverUrl);
  } catch (e) {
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
      name: s.name || 'Me'
    }));
    // send an immediate activity snapshot
    sendActivity(true).catch(() => {});
  };

  ws.onmessage = async (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === 'room_state') {
      await chrome.storage.local.set({ lastRoomState: msg.room, lastSyncAt: Date.now() });
      // star notification detection
      const s = await getState();
      const myId = s.userId;
      const me = (msg.room.members || []).find(m => m.id === myId);
      if (me) {
        const seen = s.starsSeen || 0;
        if ((me.stars || 0) > seen) {
          await chrome.storage.local.set({ starsSeen: me.stars || 0 });
          if (seen > 0) { // don't notify on first load
            chrome.notifications.create({
              type: 'basic',
              iconUrl: 'icons/icon128.png',
              title: 'Webtime Buddies: Star earned!',
              message: `You earned a star for winning the streak 15 days in a row. Total stars: ${me.stars}`
            });
          } else {
            await chrome.storage.local.set({ starsSeen: me.stars || 0 });
          }
        }
      }
    }
    if (msg.type === 'error') {
      await chrome.storage.local.set({ lastError: msg.message });
    }
  };

  ws.onclose = () => {
    wsReady = false;
    ws = null;
    scheduleReconnect();
  };
  ws.onerror = () => {
    wsReady = false;
  };
}

function disconnectWS() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }
  wsReady = false;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    const state = await getState();
    if (state.roomCode && state.serverUrl) connectWS();
  }, 5000);
}

async function sendActivity(force = false) {
  const state = await getState();
  if (!state.roomCode || !state.serverUrl) return;
  if (!wsReady || !ws || ws.readyState !== WebSocket.OPEN) {
    connectWS();
    if (!force) return;
  }
  if (!wsReady || !ws || ws.readyState !== WebSocket.OPEN) return;

  const deltaMs = pendingMs;
  const domain = pendingDomain || current.domain;
  if (deltaMs <= 0 && !force) return;

  const payload = {
    type: 'activity',
    date: todayKey(),
    deltaMs: deltaMs,
    current: {
      url: current.url,
      title: current.title,
      domain: domain,
      browser: current.browser,
      incognito: current.incognito,
      since: current.since
    }
  };
  try {
    ws.send(JSON.stringify(payload));
    pendingMs = 0;
  } catch (e) {
    // keep pendingMs to retry
  }
}

async function handleMessage(msg) {
  switch (msg.type) {
    case 'get_status': {
      const state = await getState();
      await refreshCurrentTab();
      return {
        ok: true,
        state: {
          userId: state.userId,
          name: state.name,
          roomCode: state.roomCode,
          serverUrl: state.serverUrl,
          trackingEnabled: state.trackingEnabled,
          localTotals: state.localTotals,
          lastRoomState: state.lastRoomState || null,
          lastSyncAt: state.lastSyncAt || null,
          current,
          wsReady
        }
      };
    }
    case 'save_settings': {
      const patch = {};
      if (typeof msg.name === 'string') patch.name = msg.name.slice(0, 40) || 'Me';
      if (typeof msg.roomCode === 'string') patch.roomCode = msg.roomCode.trim().toUpperCase().slice(0, 20);
      if (typeof msg.serverUrl === 'string') patch.serverUrl = msg.serverUrl.trim() || DEFAULT_SERVER;
      if (typeof msg.trackingEnabled === 'boolean') patch.trackingEnabled = msg.trackingEnabled;
      await chrome.storage.local.set(patch);
      // reconnect with new settings
      disconnectWS();
      await connectWS();
      // push name update
      const s = await getState();
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'set_name', name: s.name }));
      }
      return { ok: true };
    }
    case 'connect': {
      await connectWS();
      return { ok: true };
    }
    case 'disconnect': {
      disconnectWS();
      return { ok: true };
    }
    case 'add_treat': {
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'add_treat', from: msg.from, fromName: msg.fromName, to: msg.to, toName: msg.toName, amount: msg.amount, currency: msg.currency, note: msg.note }));
        return { ok: true };
      }
      return { ok: false, error: 'Not connected to room server' };
    }
    case 'update_treat': {
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'update_treat', treatId: msg.treatId, status: msg.status, note: msg.note }));
        return { ok: true };
      }
      return { ok: false, error: 'Not connected' };
    }
    case 'delete_treat': {
      if (wsReady && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'delete_treat', treatId: msg.treatId }));
        return { ok: true };
      }
      return { ok: false, error: 'Not connected' };
    }
    case 'sync_now': {
      await tick();
      await sendActivity(true);
      return { ok: true };
    }
    default:
      return { ok: false, error: 'Unknown message' };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg).then(sendResponse).catch(err => sendResponse({ ok: false, error: String(err) }));
  return true; // async
});

// Track window focus
chrome.windows.onFocusChanged.addListener((windowId) => {
  current.windowFocused = windowId !== chrome.windows.WINDOW_ID_NONE;
  if (current.windowFocused) {
    refreshCurrentTab().then(() => { current.since = Date.now(); });
  }
});

// Track tab activation/updates
chrome.tabs.onActivated.addListener(() => {
  refreshCurrentTab().then(() => { current.since = Date.now(); });
});
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.url || changeInfo.title)) {
    if (changeInfo.url) {
      current.url = changeInfo.url;
      current.domain = domainFromUrl(changeInfo.url);
      current.since = Date.now();
    }
    if (changeInfo.title) current.title = changeInfo.title;
  }
});

// Alarm for periodic reporting
chrome.alarms.create(REPORT_ALARM, { periodInMinutes: REPORT_INTERVAL_MIN });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === REPORT_ALARM) {
    await tick();
    await sendActivity(false);
  }
});

// On install/startup
chrome.runtime.onInstalled.addListener(async () => {
  await getState();
  await refreshCurrentTab();
  connectWS();
});
chrome.runtime.onStartup.addListener(async () => {
  await getState();
  await refreshCurrentTab();
  connectWS();
});

// Initial kick (service worker may wake up)
(async () => {
  await getState();
  await refreshCurrentTab();
  connectWS();
})();
