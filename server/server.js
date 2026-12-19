import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { readFileSync, writeFileSync, existsSync, statSync, unlinkSync, watch } from 'fs';
import { randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SERVER_DIR = join(ROOT, 'server');
const SITE_DIR = join(ROOT, 'site');
const EXT_DIR = join(ROOT, 'extension');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://webtime.redclove.space').replace(/\/$/, '');
const WS_URL = (process.env.WS_URL || PUBLIC_URL.replace(/^http/, 'ws')).replace(/\/$/, '');
const DB_PATH = join(SERVER_DIR, 'db.json');
const UPDATE_ZIP = join(SERVER_DIR, 'webtime-buddies-extension.zip');
const EXT_VERSION = JSON.parse(readFileSync(join(EXT_DIR, 'manifest.json'), 'utf8')).version;

function loadDB() {
  if (!existsSync(DB_PATH)) return { rooms: {} };
  try {
    return JSON.parse(readFileSync(DB_PATH, 'utf8'));
  } catch {
    return { rooms: {} };
  }
}

// Presence events arrive constantly, so writes are coalesced instead of hitting the disk each time.
let saveTimer = null;
function writeNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    writeFileSync(DB_PATH, JSON.stringify(db));
  } catch (err) {
    console.error('Could not save db:', err.message);
  }
}
function saveDB() {
  if (!saveTimer) saveTimer = setTimeout(writeNow, 3000);
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    writeNow();
    process.exit(0);
  });
}

function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function ensureRoom(db, roomCode) {
  if (!db.rooms[roomCode]) {
    db.rooms[roomCode] = {
      code: roomCode,
      createdAt: Date.now(),
      members: {},
      treats: [],
      lastWinnerDate: null,
      starAwards: {}
    };
  }
  return db.rooms[roomCode];
}

function ensureMember(room, userId, name) {
  if (!room.members[userId]) {
    room.members[userId] = {
      id: userId,
      name: name || 'Anonymous',
      joinedAt: Date.now(),
      lastSeen: Date.now(),
      online: false,
      studying: false,
      counting: false,
      liveSince: null,
      timeline: {},
      sessions: {},
      current: { url: '', title: '', domain: '', browser: '', incognito: false, since: Date.now() },
      totals: {},
      dailyDomains: {},
      stars: 0,
      streak: 0,
      lastWinDate: null
    };
  } else {
    if (name) room.members[userId].name = name;
    room.members[userId].lastSeen = Date.now();
  }
  return room.members[userId];
}

// "Today" is whatever day the clients report, so a server in another timezone still agrees with them.
function roomDate(room) {
  const cutoff = Date.now() - 18 * 3600 * 1000;
  let best = '';
  for (const m of Object.values(room.members)) {
    if (m.lastDate && (m.lastSeen || 0) > cutoff && m.lastDate > best) best = m.lastDate;
  }
  return best || todayKey();
}

function dailyTotal(member, date) {
  return member.totals[date] || 0;
}

function computeStreaks(room) {
  const members = Object.values(room.members);
  if (!members.length) return;
  const dates = new Set();
  for (const m of members) Object.keys(m.totals || {}).forEach(d => dates.add(d));
  const sorted = Array.from(dates).sort();
  if (!sorted.length) {
    members.forEach(m => { m.streak = 0; });
    return;
  }
  const winnerByDate = {};
  for (const date of sorted) {
    let bestId = null;
    let bestMs = 0;
    let tie = false;
    for (const m of members) {
      const ms = dailyTotal(m, date);
      if (ms > bestMs) {
        bestMs = ms;
        bestId = m.id;
        tie = false;
      } else if (ms > 0 && ms === bestMs && bestId !== m.id) {
        tie = true;
      }
    }
    winnerByDate[date] = !tie && bestMs > 0 ? bestId : null;
  }
  const today = roomDate(room);
  for (const m of members) {
    let streak = 0;
    for (const d of sorted.filter(d => d <= today).reverse()) {
      const winner = winnerByDate[d];
      if (winner === m.id) {
        streak += 1;
      } else {
        const dayTotal = members.reduce((s, mm) => s + dailyTotal(mm, d), 0);
        if (dayTotal === 0 && d === today) continue;
        break;
      }
    }
    m.streak = streak;
    if (streak > 0 && streak % 15 === 0) {
      const milestoneKey = `${m.id}:milestone:${streak}`;
      if (!room.starAwards[milestoneKey]) {
        room.starAwards[milestoneKey] = true;
        m.stars = (m.stars || 0) + 1;
        room._lastAward = { userId: m.id, stars: m.stars, streak, at: Date.now() };
      }
    }
  }
}

const HISTORY_DAYS = 30;

function publicMember(m, room) {
  const live = !!m.online && !!m.studying;
  return {
    id: m.id,
    name: m.name,
    online: m.online,
    studying: live,
    counting: live && !!m.counting,
    liveSince: live && m.counting ? m.liveSince : null,
    domain: live ? (m.current && m.current.domain) || '' : '',
    browser: live ? (m.current && m.current.browser) || '' : '',
    lastSeen: m.lastSeen,
    todayMs: dailyTotal(m, roomDate(room)),
    totals: m.totals,
    stars: m.stars || 0,
    streak: m.streak || 0,
    current: live ? { domain: (m.current && m.current.domain) || '', browser: (m.current && m.current.browser) || '', since: m.current && m.current.since } : { domain: '', browser: '', since: 0 }
  };
}

function publicRoomState(room) {
  computeStreaks(room);
  return {
    code: room.code,
    members: Object.values(room.members).map(m => publicMember(m, room)),
    today: roomDate(room),
    treats: room.treats.slice(-100).reverse(),
    serverTime: Date.now()
  };
}

function historyFor(member, date) {
  const days = Array.from(new Set([
    ...Object.keys(member.dailyDomains || {}),
    ...Object.keys(member.timeline || {}),
    ...Object.keys(member.sessions || {})
  ])).sort().reverse().slice(0, 14);
  const sites = Object.entries((member.dailyDomains || {})[date] || {})
    .map(([d, ms]) => ({ d, ms }))
    .sort((a, b) => b.ms - a.ms);
  return {
    type: 'history',
    userId: member.id,
    date,
    days,
    totalMs: dailyTotal(member, date),
    sites,
    timeline: ((member.timeline || {})[date] || []).slice(-200),
    sessions: (member.sessions || {})[date] || [],
    serverTime: Date.now()
  };
}

function pruneHistory(member) {
  const cutoff = todayKey(Date.now() - HISTORY_DAYS * 86400000);
  for (const bag of [member.dailyDomains, member.timeline, member.sessions]) {
    if (!bag) continue;
    for (const d of Object.keys(bag)) if (d < cutoff) delete bag[d];
  }
}

// Room codes act as the only password, so they are never listed anywhere.
function roomSummary(room) {
  return {
    members: Object.keys(room.members).length,
    online: Object.values(room.members).filter(m => m.online).length,
    createdAt: room.createdAt
  };
}

const db = loadDB();
const recentJoins = [];

function buildUpdateZip() {
  try {
    if (existsSync(UPDATE_ZIP)) unlinkSync(UPDATE_ZIP);
    execFileSync('zip', ['-q', '-r', UPDATE_ZIP, '.', '-x', '*.DS_Store'], { cwd: EXT_DIR });
  } catch (err) {
    console.error('Could not build extension update zip:', err.message);
  }
}

buildUpdateZip();

const extWatcher = existsSync(EXT_DIR)
  ? watch(EXT_DIR, { recursive: true }, () => {
      clearTimeout(extWatcher.timer);
      extWatcher.timer = setTimeout(buildUpdateZip, 300);
    })
  : null;

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const json = (status, data, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(data));
  };

  if (url.pathname === '/health') {
    return json(200, { ok: true, rooms: Object.keys(db.rooms).length, version: EXT_VERSION, wsUrl: WS_URL });
  }
  if (url.pathname === '/api/config') {
    return json(200, { serverUrl: WS_URL, version: EXT_VERSION, publicUrl: PUBLIC_URL });
  }
  if (url.pathname === '/api/rooms') {
    return json(200, { rooms: Object.values(db.rooms).map(roomSummary) });
  }
  if (url.pathname === '/api/diagnostics') {
    return json(200, { recentJoins, now: Date.now() });
  }
  if (url.pathname === '/api/extension/update') {
    return json(200, {
      version: EXT_VERSION,
      url: `${PUBLIC_URL}/api/extension/latest.zip`,
      filename: `webtime-buddies-${EXT_VERSION}.zip`,
      notes: 'Extension update'
    });
  }
  if (url.pathname === '/api/extension/latest.zip') {
    if (!existsSync(UPDATE_ZIP)) buildUpdateZip();
    if (!existsSync(UPDATE_ZIP)) {
      res.writeHead(500);
      res.end('Update package unavailable');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="webtime-buddies-${EXT_VERSION}.zip"`,
      'Content-Length': statSync(UPDATE_ZIP).size,
      'Cache-Control': 'no-store'
    });
    res.end(readFileSync(UPDATE_ZIP));
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const file = join(SITE_DIR, 'index.html');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(readFileSync(file));
    return;
  }
  if (url.pathname === '/site.css') {
    const file = join(SITE_DIR, 'site.css');
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(readFileSync(file));
    return;
  }
  if (url.pathname === '/site.js') {
    const file = join(SITE_DIR, 'site.js');
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(readFileSync(file));
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

function cleanDomain(value) {
  const d = String(value || '').toLowerCase().trim().slice(0, 100);
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(d) ? d : '';
}

function streakSnapshot(room) {
  computeStreaks(room);
  return Object.values(room.members).map(m => `${m.id}:${m.streak || 0}:${m.stars || 0}`).join('|');
}

// Sends just the changed member. A full room state goes out only if streaks or stars moved.
function announce(roomCode, room, member, before) {
  const after = streakSnapshot(room);
  const payload = after !== before
    ? { type: 'room_state', room: publicRoomState(room) }
    : { type: 'member', member: publicMember(member, room), serverTime: Date.now() };
  send(roomCode, payload);
}

function send(roomCode, payload) {
  const text = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1 && client._roomCode === roomCode) client.send(text);
  }
}

const wss = new WebSocketServer({ server });

// Drop dead connections so a closed laptop never looks like it is still studying.
const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (client._alive === false) {
      client.terminate();
      continue;
    }
    client._alive = false;
    try { client.ping(); } catch {}
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

wss.on('connection', ws => {
  ws._alive = true;
  ws.on('pong', () => { ws._alive = true; });
  ws._roomCode = null;
  ws._userId = null;

  ws.on('message', raw => {
    ws._alive = true;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'join') {
      const roomCode = String(msg.roomCode || '').trim().toUpperCase().slice(0, 20);
      const userId = String(msg.userId || '').trim().slice(0, 60);
      const name = String(msg.name || 'Anonymous').trim().slice(0, 40);
      if (!roomCode || !userId) {
        ws.send(JSON.stringify({ type: 'error', message: 'roomCode and userId required' }));
        return;
      }
      const room = ensureRoom(db, roomCode);
      const member = ensureMember(room, userId, name);
      member.online = true;
      // The client re-announces its real state right after joining.
      member.studying = false;
      member.counting = false;
      member.liveSince = null;
      member.lastSeen = Date.now();
      ws._roomCode = roomCode;
      ws._userId = userId;
      recentJoins.unshift({
        at: Date.now(),
        name,
        version: String(msg.version || 'unknown').slice(0, 20)
      });
      recentJoins.length = Math.min(recentJoins.length, 50);
      console.log('join', name, recentJoins[0].version);
      saveDB();
      ws.send(JSON.stringify({ type: 'joined', room: publicRoomState(room), userId }));
      broadcast(roomCode);
      return;
    }

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', t: Date.now() }));
      return;
    }

    const room = db.rooms[ws._roomCode];
    if (!room) {
      ws.send(JSON.stringify({ type: 'error', message: 'Join a room first' }));
      return;
    }
    const member = room.members[ws._userId];
    if (!member) return;

    // Event-driven presence: sent only when something changes (start, stop, pause, resume, new site),
    // plus a small flush while studying. Viewers tick the clock locally from `liveSince`, so no
    // per-second traffic is ever needed.
    if (msg.type === 'presence' || msg.type === 'activity') {
      const now = Date.now();
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(msg.date)) ? msg.date : todayKey();
      const deltaMs = Math.max(0, Math.min(Number(msg.deltaMs) || 0, 4 * 3600 * 1000));
      const studying = msg.studying === true;
      const counting = studying && msg.counting !== false;
      const wasStudying = member.studying;
      const before = streakSnapshot(room);

      if (deltaMs > 0) {
        member.totals[date] = (member.totals[date] || 0) + deltaMs;
        member.dailyDomains[date] = member.dailyDomains[date] || {};
        const sites = msg.sites && typeof msg.sites === 'object' ? Object.entries(msg.sites).slice(0, 40) : [];
        let credited = 0;
        for (const [d, ms] of sites) {
          const domain = cleanDomain(d);
          const amount = Math.max(0, Math.min(Number(ms) || 0, deltaMs));
          if (!domain || !amount || credited + amount > deltaMs) continue;
          member.dailyDomains[date][domain] = (member.dailyDomains[date][domain] || 0) + amount;
          credited += amount;
        }
        const rest = deltaMs - credited;
        if (rest > 0) member.dailyDomains[date]['(other)'] = (member.dailyDomains[date]['(other)'] || 0) + rest;
      }
      if (Array.isArray(msg.visits)) {
        member.timeline[date] = member.timeline[date] || [];
        for (const v of msg.visits.slice(0, 60)) {
          const domain = cleanDomain(v && v.d);
          const ms = Math.max(0, Math.min(Number(v && v.ms) || 0, 4 * 3600 * 1000));
          const t = Number(v && v.t) || now;
          if (domain && ms) member.timeline[date].push({ d: domain, t, ms });
        }
        if (member.timeline[date].length > 300) member.timeline[date] = member.timeline[date].slice(-300);
      }
      if (msg.session && Number(msg.session.ms) > 0) {
        member.sessions[date] = member.sessions[date] || [];
        member.sessions[date].push({
          start: Number(msg.session.start) || now,
          end: Number(msg.session.end) || now,
          ms: Math.min(Number(msg.session.ms) || 0, 24 * 3600 * 1000)
        });
        member.sessions[date] = member.sessions[date].slice(-50);
      }

      member.studying = studying;
      member.counting = counting;
      member.liveSince = counting ? now : null;
      member.current = {
        url: '',
        title: '',
        domain: studying ? cleanDomain(msg.domain || (msg.current && msg.current.domain)) : '',
        browser: studying ? String(msg.browser || (msg.current && msg.current.browser) || '').slice(0, 60) : '',
        incognito: false,
        since: Number(msg.since) || now
      };
      member.lastSeen = now;
      member.lastDate = date;
      member.online = true;
      if (!wasStudying || deltaMs > 0) pruneHistory(member);
      saveDB();
      announce(ws._roomCode, room, member, before);
      return;
    }

    if (msg.type === 'history_request') {
      const target = room.members[String(msg.userId || member.id)];
      if (!target) return;
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(msg.date)) ? msg.date : todayKey();
      ws.send(JSON.stringify(historyFor(target, date)));
      return;
    }

    if (msg.type === 'set_name') {
      member.name = String(msg.name || member.name).trim().slice(0, 40);
      saveDB();
      broadcast(ws._roomCode);
      return;
    }

    if (msg.type === 'message') {
      const to = String(msg.to || 'all').slice(0, 60);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!text) return;
      const payload = JSON.stringify({ type: 'message', from: member.id, fromName: member.name, to, text, at: Date.now() });
      for (const client of wss.clients) {
        if (client.readyState !== 1 || client === ws || client._roomCode !== ws._roomCode) continue;
        if (to !== 'all' && client._userId !== to) continue;
        client.send(payload);
      }
      return;
    }

    if (msg.type === 'add_treat') {
      const fromId = String(msg.from || member.id).slice(0, 60);
      const toId = String(msg.to || '').slice(0, 60);
      const fromMember = room.members[fromId];
      const toMember = room.members[toId];
      room.treats.push({
        id: randomUUID(),
        from: fromId,
        fromName: fromMember ? fromMember.name : String(msg.fromName || member.name).slice(0, 40),
        to: toId,
        toName: toMember ? toMember.name : String(msg.toName || '').slice(0, 40),
        amount: Math.round(Math.max(0, Number(msg.amount) || 0) * 100) / 100,
        currency: String(msg.currency || 'USD').slice(0, 6).toUpperCase(),
        note: String(msg.note || '').slice(0, 140),
        status: 'owed',
        createdAt: Date.now()
      });
      saveDB();
      broadcast(ws._roomCode);
      return;
    }

    if (msg.type === 'update_treat') {
      const treat = room.treats.find(t => t.id === msg.treatId);
      if (treat) {
        if (msg.status === 'paid' || msg.status === 'owed') treat.status = msg.status;
        if (typeof msg.note === 'string') treat.note = String(msg.note).slice(0, 140);
        saveDB();
        broadcast(ws._roomCode);
      }
      return;
    }

    if (msg.type === 'delete_treat') {
      room.treats = room.treats.filter(t => t.id !== msg.treatId);
      saveDB();
      broadcast(ws._roomCode);
      return;
    }

    if (msg.type === 'sync_request') {
      ws.send(JSON.stringify({ type: 'room_state', room: publicRoomState(room) }));
    }
  });

  ws.on('close', () => {
    if (ws._roomCode && ws._userId && db.rooms[ws._roomCode]) {
      const room = db.rooms[ws._roomCode];
      const member = room.members[ws._userId];
      // Another tab/connection of the same person may still be open.
      const stillOnline = Array.from(wss.clients).some(c => c !== ws && c.readyState === 1 && c._roomCode === ws._roomCode && c._userId === ws._userId);
      if (member && !stillOnline) {
        member.online = false;
        member.studying = false;
        member.counting = false;
        member.liveSince = null;
        member.current = { url: '', title: '', domain: '', browser: '', incognito: false, since: Date.now() };
        member.lastSeen = Date.now();
        saveDB();
        send(ws._roomCode, { type: 'member', member: publicMember(member, room), serverTime: Date.now() });
      }
    }
  });
});

function broadcast(roomCode) {
  const room = db.rooms[roomCode];
  if (!room) return;
  const payload = JSON.stringify({ type: 'room_state', room: publicRoomState(room) });
  for (const client of wss.clients) {
    if (client.readyState === 1 && client._roomCode === roomCode) client.send(payload);
  }
}

server.listen(PORT, HOST, () => {
  console.log(`Webtime Buddies listening on http://${HOST}:${PORT}`);
  console.log(`WebSocket URL: ${WS_URL}`);
});
