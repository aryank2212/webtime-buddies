import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { randomUUID } from 'crypto';

const PORT = process.env.PORT || 8787;
const DB_PATH = new URL('./db.json', import.meta.url);

function loadDB() {
  if (!existsSync(DB_PATH)) {
    return { rooms: {} };
  }
  try {
    return JSON.parse(readFileSync(DB_PATH, 'utf8'));
  } catch {
    return { rooms: {} };
  }
}

function saveDB(db) {
  writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function ensureRoom(db, roomCode) {
  if (!db.rooms[roomCode]) {
    db.rooms[roomCode] = {
      code: roomCode,
      createdAt: Date.now(),
      members: {},
      treats: [],
      lastWinnerDate: null,
      starAwards: {} // key: userId:date -> true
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
      current: {
        url: '',
        title: '',
        domain: '',
        browser: '',
        incognito: false,
        since: Date.now()
      },
      totals: {}, // date -> ms
      dailyDomains: {}, // date -> {domain: ms}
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

function getDailyTotal(member, date) {
  return member.totals[date] || 0;
}

function computeStreaks(room) {
  // Determine consecutive-day wins for each member based on daily totals.
  // A "win" for a day means strictly highest total among members who have any time that day.
  // Streak counts consecutive win days ending today or yesterday (if today not decided yet).
  const members = Object.values(room.members);
  if (members.length === 0) return;

  // collect all dates seen
  const dates = new Set();
  for (const m of members) {
    Object.keys(m.totals || {}).forEach(d => dates.add(d));
  }
  const sorted = Array.from(dates).sort();
  if (sorted.length === 0) {
    members.forEach(m => { m.streak = 0; });
    return;
  }

  // build winner by date
  const winnerByDate = {};
  for (const date of sorted) {
    let bestId = null;
    let bestMs = 0;
    let tie = false;
    for (const m of members) {
      const ms = getDailyTotal(m, date);
      if (ms > bestMs) {
        bestMs = ms;
        bestId = m.id;
        tie = false;
      } else if (ms > 0 && ms === bestMs && bestId !== m.id) {
        tie = true;
      }
    }
    winnerByDate[date] = (!tie && bestMs > 0) ? bestId : null;
  }

  // compute streak per member as consecutive wins ending at the most recent day they appear in
  const today = todayKey();
  for (const m of members) {
    let streak = 0;
    // walk backwards from today through sorted dates
    // include today even if 0? only count if they actually won that day
    const allDates = sorted.filter(d => d <= today);
    for (let i = allDates.length - 1; i >= 0; i--) {
      const d = allDates[i];
      const winner = winnerByDate[d];
      if (winner === m.id) {
        streak += 1;
      } else if (winner === null) {
        // no winner that day (tie or nobody) breaks streak only if there was activity? treat as break
        // but don't break if it's today and day just started (no activity) - check totals sum
        const dayTotal = members.reduce((s, mm) => s + getDailyTotal(mm, d), 0);
        if (dayTotal === 0 && d === today) {
          continue; // day not started
        }
        break;
      } else {
        // someone else won
        // if today has no activity yet, ignore today
        const dayTotal = members.reduce((s, mm) => s + getDailyTotal(mm, d), 0);
        if (dayTotal === 0 && d === today) continue;
        break;
      }
    }
    m.streak = streak;
    // award star when streak hits 15 and not already awarded for this milestone day
    if (streak > 0 && streak % 15 === 0) {
      const awardKey = `${m.id}:${today}:${streak}`;
      if (!room.starAwards[awardKey]) {
        // also guard: only award once per streak milestone by checking any award for this streak value on recent day
        const milestoneKey = `${m.id}:milestone:${streak}`;
        if (!room.starAwards[milestoneKey]) {
          room.starAwards[milestoneKey] = true;
          room.starAwards[awardKey] = true;
          m.stars = (m.stars || 0) + 1;
          room._lastAward = { userId: m.id, stars: m.stars, streak, at: Date.now() };
        }
      }
    }
  }
}

function publicRoomState(room) {
  computeStreaks(room);
  return {
    code: room.code,
    members: Object.values(room.members).map(m => ({
      id: m.id,
      name: m.name,
      online: m.online,
      lastSeen: m.lastSeen,
      current: m.current,
      todayMs: getDailyTotal(m, todayKey()),
      totals: m.totals,
      stars: m.stars || 0,
      streak: m.streak || 0
    })),
    treats: room.treats.slice(-100).reverse(),
    serverTime: Date.now(),
    today: todayKey()
  };
}

function broadcast(roomCode) {
  const room = db.rooms[roomCode];
  if (!room) return;
  const payload = JSON.stringify({ type: 'room_state', room: publicRoomState(room) });
  for (const client of wss.clients) {
    if (client.readyState === 1 && client._roomCode === roomCode) {
      client.send(payload);
    }
  }
}

const db = loadDB();

const server = createServer((req, res) => {
  // Simple health/CORS endpoint
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: Object.keys(db.rooms).length }));
    return;
  }
  if (req.url === '/' ) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Webtime Buddies sync server is running.\n');
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws._roomCode = null;
  ws._userId = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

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
      member.lastSeen = Date.now();
      ws._roomCode = roomCode;
      ws._userId = userId;
      saveDB(db);
      ws.send(JSON.stringify({ type: 'joined', room: publicRoomState(room), userId }));
      broadcast(roomCode);
      return;
    }

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', t: Date.now() }));
      return;
    }

    // All other messages require a joined room
    const room = db.rooms[ws._roomCode];
    if (!room) {
      ws.send(JSON.stringify({ type: 'error', message: 'Join a room first' }));
      return;
    }
    const member = room.members[ws._userId];
    if (!member) return;

    if (msg.type === 'activity') {
      // msg: { current: {url,title,domain,browser,incognito}, deltaMs, date }
      const date = msg.date || todayKey();
      const deltaMs = Math.max(0, Math.min(Number(msg.deltaMs) || 0, 60000 * 10)); // cap 10 min per report
      if (deltaMs > 0) {
        member.totals[date] = (member.totals[date] || 0) + deltaMs;
        member.dailyDomains[date] = member.dailyDomains[date] || {};
        const domain = (msg.current && msg.current.domain) || 'unknown';
        member.dailyDomains[date][domain] = (member.dailyDomains[date][domain] || 0) + deltaMs;
      }
      if (msg.current) {
        member.current = {
          url: String(msg.current.url || '').slice(0, 500),
          title: String(msg.current.title || '').slice(0, 200),
          domain: String(msg.current.domain || '').slice(0, 200),
          browser: String(msg.current.browser || '').slice(0, 60),
          incognito: !!msg.current.incognito,
          since: msg.current.since || Date.now()
        };
      }
      member.lastSeen = Date.now();
      member.online = true;
      saveDB(db);
      broadcast(ws._roomCode);
      return;
    }

    if (msg.type === 'set_name') {
      member.name = String(msg.name || member.name).trim().slice(0, 40);
      saveDB(db);
      broadcast(ws._roomCode);
      return;
    }

    if (msg.type === 'add_treat') {
      const fromId = String(msg.from || member.id).slice(0, 60);
      const toId = String(msg.to || '').slice(0, 60);
      const fromMember = room.members[fromId];
      const toMember = room.members[toId];
      const treat = {
        id: randomUUID(),
        from: fromId,
        fromName: fromMember ? fromMember.name : String(msg.fromName || member.name).slice(0, 40),
        to: toId,
        toName: toMember ? toMember.name : String(msg.toName || '').slice(0, 40),
        amount: Math.round(Math.max(0, Number(msg.amount) || 0) * 100) / 100,
        currency: String(msg.currency || 'USD').slice(0, 6).toUpperCase(),
        note: String(msg.note || '').slice(0, 140),
        status: 'owed', // owed | paid
        createdAt: Date.now()
      };
      room.treats.push(treat);
      saveDB(db);
      broadcast(ws._roomCode);
      return;
    }

    if (msg.type === 'update_treat') {
      const treat = room.treats.find(t => t.id === msg.treatId);
      if (treat) {
        if (msg.status === 'paid' || msg.status === 'owed') treat.status = msg.status;
        if (typeof msg.note === 'string') treat.note = String(msg.note).slice(0, 140);
        saveDB(db);
        broadcast(ws._roomCode);
      }
      return;
    }

    if (msg.type === 'delete_treat') {
      room.treats = room.treats.filter(t => t.id !== msg.treatId);
      saveDB(db);
      broadcast(ws._roomCode);
      return;
    }

    if (msg.type === 'sync_request') {
      ws.send(JSON.stringify({ type: 'room_state', room: publicRoomState(room) }));
      return;
    }
  });

  ws.on('close', () => {
    if (ws._roomCode && ws._userId && db.rooms[ws._roomCode]) {
      const member = db.rooms[ws._roomCode].members[ws._userId];
      if (member) {
        member.online = false;
        member.lastSeen = Date.now();
        saveDB(db);
        broadcast(ws._roomCode);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`Webtime Buddies server listening on http://localhost:${PORT}`);
});
