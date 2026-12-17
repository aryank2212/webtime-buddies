// Webtime Buddies - popup UI

const $ = (id) => document.getElementById(id);
const tabs = Array.from(document.querySelectorAll('.tab'));
const panels = Array.from(document.querySelectorAll('.tab-panel'));

let currentStatus = null;

function fmtDuration(ms) {
  ms = Math.max(0, Math.floor(ms || 0));
  const totalMin = Math.floor(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h <= 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

function fmtTimeAgo(ts) {
  if (!ts) return 'never';
  const diff = Date.now() - ts;
  if (diff < 15000) return 'just now';
  if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return `${Math.floor(diff / 86400000)}d ago`;
}

function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
    ' ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getInitial(name) {
  const n = (name || '?').trim();
  return n ? n[0].toUpperCase() : '?';
}

async function sendMsg(msg) {
  return chrome.runtime.sendMessage(msg);
}

function showMsg(el, text, isError = false) {
  el.textContent = text;
  el.className = 'form-msg' + (isError ? ' error' : '');
  if (text) setTimeout(() => { if (el.textContent === text) el.textContent = ''; }, 3000);
}

function switchTab(name) {
  tabs.forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  panels.forEach(p => p.classList.toggle('active', p.id === `tab-${name}`));
}

tabs.forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));

function detectBrowserLabel() {
  const ua = navigator.userAgent || '';
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const brandStr = brands.map(b => b.brand).join(' ');
  if (brandStr.includes('Brave') || navigator.brave) return 'Brave';
  if (brandStr.includes('Opera') || ua.includes('OPR/')) return 'Opera';
  if (brandStr.includes('Vivaldi') || ua.includes('Vivaldi')) return 'Vivaldi';
  if (brandStr.includes('Microsoft Edge') || ua.includes('Edg/')) return 'Edge';
  if (brandStr.includes('Google Chrome') || ua.includes('Chrome/')) return 'Chrome';
  if (ua.includes('Firefox/')) return 'Firefox';
  if (ua.includes('Safari/')) return 'Safari';
  return 'Browser';
}

function render(status) {
  currentStatus = status;
  const s = status.state;
  const room = s.lastRoomState;
  const me = room ? (room.members || []).find(m => m.id === s.userId) : null;

  // header status
  const connected = !!(s.wsReady && room);
  $('statusDot').className = 'status-dot ' + (connected ? 'online' : (s.roomCode ? 'connecting' : ''));
  $('statusText').textContent = connected ? 'Live' : (s.roomCode ? 'Connecting…' : 'No room');

  // me panel
  $('meName').textContent = s.name || 'Me';
  $('meMeta').textContent = s.roomCode ? `Room: ${s.roomCode} · ${connected ? 'synced' : 'waiting for server'}` : 'Set a room code in Settings';
  $('myTimeToday').textContent = fmtDuration(me ? me.todayMs : getLocalTodayTotal(s));

  const current = s.current || {};
  $('currentSite').textContent = current.domain || 'Nothing tracked yet';
  const metaParts = [];
  if (current.title) metaParts.push(current.title);
  if (current.browser) metaParts.push(current.browser);
  if (current.incognito) metaParts.push('Incognito');
  if (!s.trackingEnabled) metaParts.push('Tracking paused');
  $('currentMeta').textContent = metaParts.join(' · ') || 'Open a tab to start tracking';

  $('myStreak').textContent = me ? (me.streak || 0) : 0;
  $('myStars').textContent = me ? (me.stars || 0) : 0;
  $('roomCount').textContent = room ? (room.members || []).length : 0;

  // footer
  $('footSync').textContent = s.lastSyncAt ? `Synced ${fmtTimeAgo(s.lastSyncAt)}` : 'Not synced yet';
  $('footBrowser').textContent = detectBrowserLabel();

  renderBuddies(s, room);
  renderStreaks(s, room);
  renderTreats(s, room);
  renderSettings(s);
}

function getLocalTodayTotal(s) {
  const d = new Date();
  const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  return (s.localTotals && s.localTotals[key] && s.localTotals[key].totalMs) || 0;
}

function renderBuddies(s, room) {
  const container = $('buddiesList');
  if (!room || !(room.members || []).length) {
    container.innerHTML = '<div class="empty">Join a room in Settings to see your friends here. Share the same room code and server URL.</div>';
    return;
  }
  const members = [...room.members].sort((a, b) => (b.todayMs || 0) - (a.todayMs || 0));
  container.innerHTML = members.map(m => {
    const isMe = m.id === s.userId;
    const domain = (m.current && m.current.domain) || 'No activity yet';
    const title = (m.current && m.current.title) || (m.online ? 'Active now' : 'Last seen ' + fmtTimeAgo(m.lastSeen));
    const browser = (m.current && m.current.browser) || 'Unknown';
    const incog = m.current && m.current.incognito;
    const presence = m.online ? '<span class="pres-dot on"></span>Online' : `<span class="pres-dot"></span>Seen ${fmtTimeAgo(m.lastSeen)}`;
    return `
      <article class="buddy-card ${isMe ? 'is-me' : ''}">
        <div class="buddy-top">
          <div class="buddy-name-row">
            <div class="avatar">${escapeHtml(getInitial(m.name))}</div>
            <div style="min-width:0">
              <div class="buddy-name">${escapeHtml(m.name || 'Anonymous')}${isMe ? ' <span style="color:var(--ink-faint);font-weight:600">(you)</span>' : ''}</div>
              <div class="buddy-presence">${presence}</div>
            </div>
          </div>
          <div class="buddy-time">${fmtDuration(m.todayMs || 0)}</div>
        </div>
        <div class="buddy-activity">
          <div class="buddy-domain">${escapeHtml(domain)}</div>
          <div class="buddy-title">${escapeHtml(title)}</div>
        </div>
        <div class="buddy-footer">
          <span class="badge browser">${escapeHtml(browser)}</span>
          ${incog ? '<span class="badge incognito">Incognito</span>' : ''}
          <span>⭐ ${m.stars || 0}</span>
          <span>🔥 ${m.streak || 0} day streak</span>
        </div>
      </article>`;
  }).join('');
}

function renderStreaks(s, room) {
  const container = $('streakList');
  if (!room || !(room.members || []).length) {
    container.innerHTML = '<div class="empty">No room data yet. Join a room to start tracking streaks.</div>';
    return;
  }
  const members = [...room.members].sort((a, b) => (b.streak || 0) - (a.streak || 0) || (b.todayMs || 0) - (a.todayMs || 0));
  container.innerHTML = members.map((m, i) => {
    const isMe = m.id === s.userId;
    const stars = Math.max(0, m.stars || 0);
    const starStr = stars > 0 ? '⭐'.repeat(Math.min(stars, 8)) + (stars > 8 ? ` +${stars-8}` : '') : '—';
    const leader = i === 0 && (m.streak || 0) > 0;
    return `
      <div class="streak-card ${leader ? 'leader' : ''}">
        <div class="streak-left">
          <div class="streak-rank">${i + 1}</div>
          <div style="min-width:0">
            <div class="streak-name">${escapeHtml(m.name || 'Anonymous')}${isMe ? ' <span style="color:var(--ink-faint);font-weight:600">(you)</span>' : ''}</div>
            <div class="streak-sub">${fmtDuration(m.todayMs || 0)} today</div>
          </div>
        </div>
        <div class="streak-right">
          <div class="streak-count">${m.streak || 0}<span>days</span></div>
          <div class="stars-row" title="${stars} star(s)">${starStr}</div>
        </div>
      </div>`;
  }).join('');
}

function renderTreats(s, room) {
  const members = (room && room.members) || [];
  const treats = (room && room.treats) || [];
  const myId = s.userId;

  // form selects
  const fromSel = $('treatFrom');
  const toSel = $('treatTo');
  const prevFrom = fromSel.value;
  const prevTo = toSel.value;
  const options = members.length
    ? members.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name || 'Anonymous')}${m.id === myId ? ' (you)' : ''}</option>`).join('')
    : '<option value="">Join a room first</option>';
  fromSel.innerHTML = options;
  toSel.innerHTML = options;
  // defaults: from = me, to = other
  if (members.length) {
    if (prevFrom && members.some(m => m.id === prevFrom)) fromSel.value = prevFrom;
    else fromSel.value = myId;
    if (prevTo && members.some(m => m.id === prevTo)) toSel.value = prevTo;
    else {
      const other = members.find(m => m.id !== myId);
      toSel.value = other ? other.id : myId;
    }
  }

  // summary
  let youOwe = 0;
  let owedToYou = 0;
  const currencyCounts = {};
  for (const t of treats) {
    if (t.status !== 'owed') continue;
    const amt = Number(t.amount) || 0;
    const cur = t.currency || 'USD';
    if (t.from === myId) { youOwe += amt; currencyCounts[cur] = (currencyCounts[cur] || 0) + amt; }
    if (t.to === myId) { owedToYou += amt; }
  }
  // Simple display: show primary currency or just number
  const primaryCurrency = Object.keys(currencyCounts)[0] || (treats[0] && treats[0].currency) || 'USD';
  $('youOwe').textContent = formatMoney(youOwe, primaryCurrency);
  $('owedToYou').textContent = formatMoney(owedToYou, primaryCurrency);

  // list
  const list = $('treatList');
  if (!treats.length) {
    list.innerHTML = '<div class="empty">No treats yet. A bet\'s only real when it\'s written down.</div>';
    return;
  }
  list.innerHTML = treats.map(t => {
    const isPaid = t.status === 'paid';
    const canAct = true; // anyone in room can mark paid/delete (friends trust)
    return `
      <div class="treat-item ${isPaid ? 'paid' : ''}">
        <div class="treat-top">
          <div class="treat-who">
            ${escapeHtml(t.fromName || 'Someone')}
            <span class="arrow">→</span>
            ${escapeHtml(t.toName || 'Someone')}
          </div>
          <div class="treat-amount">${formatMoney(t.amount, t.currency || 'USD')}</div>
        </div>
        ${t.note ? `<p class="treat-note">${escapeHtml(t.note)}</p>` : ''}
        <div class="treat-bottom">
          <span class="treat-date">${fmtDate(t.createdAt)}</span>
          <div class="treat-actions">
            <span class="status-tag ${isPaid ? 'paid' : 'owed'}">${isPaid ? 'Paid' : 'Owed'}</span>
            ${canAct ? `
              <button class="btn ghost small" data-action="toggle-treat" data-id="${escapeHtml(t.id)}" data-status="${isPaid ? 'owed' : 'paid'}">${isPaid ? 'Undo' : 'Mark paid'}</button>
              <button class="btn ghost small danger" data-action="delete-treat" data-id="${escapeHtml(t.id)}" title="Delete">✕</button>
            ` : ''}
          </div>
        </div>
      </div>`;
  }).join('');
}

function formatMoney(amount, currency) {
  const n = Number(amount) || 0;
  const cur = (currency || 'USD').toUpperCase();
  // simple formatting; avoid Intl issues for unknown codes
  const symbols = { USD: '$', EUR: '€', GBP: '£', INR: '₹', JPY: '¥', CAD: '$', AUD: '$' };
  const sym = symbols[cur];
  const num = n % 1 === 0 ? String(n) : n.toFixed(2);
  if (sym) return `${sym}${num}`;
  return `${num} ${cur}`;
}

function renderSettings(s) {
  // Only set values if the user isn't actively typing (avoid clobbering)
  const active = document.activeElement;
  if (active !== $('nameInput')) $('nameInput').value = s.name || '';
  if (active !== $('roomInput')) $('roomInput').value = s.roomCode || '';
  if (active !== $('serverInput')) $('serverInput').value = s.serverUrl || 'ws://localhost:8787';
  $('trackingToggle').checked = s.trackingEnabled !== false;
}

async function refresh() {
  try {
    const status = await sendMsg({ type: 'get_status' });
    if (status && status.ok) render(status);
  } catch (e) {
    console.error(e);
  }
}

// Settings form
$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('nameInput').value.trim() || 'Me';
  const roomCode = $('roomInput').value.trim().toUpperCase();
  const serverUrl = $('serverInput').value.trim() || 'ws://localhost:8787';
  const trackingEnabled = $('trackingToggle').checked;
  const res = await sendMsg({ type: 'save_settings', name, roomCode, serverUrl, trackingEnabled });
  if (res && res.ok) {
    showMsg($('settingsMsg'), roomCode ? 'Saved. Connecting to room…' : 'Saved.');
    await refresh();
  } else {
    showMsg($('settingsMsg'), (res && res.error) || 'Could not save.', true);
  }
});

$('syncNowBtn').addEventListener('click', async () => {
  $('syncNowBtn').textContent = 'Syncing…';
  await sendMsg({ type: 'sync_now' });
  await refresh();
  $('syncNowBtn').textContent = 'Sync now';
  showMsg($('settingsMsg'), 'Synced.');
});

$('genRoomBtn').addEventListener('click', () => {
  const words = ['FOCUS', 'GRIND', 'SHIP', 'DEEP', 'FLOW', 'HUSTLE', 'SPRINT'];
  const w = words[Math.floor(Math.random() * words.length)];
  const n = Math.floor(100 + Math.random() * 900);
  $('roomInput').value = `${w}-${n}`;
});

// Treat form
$('treatForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const from = $('treatFrom').value;
  const to = $('treatTo').value;
  const amount = parseFloat($('treatAmount').value);
  const currency = $('treatCurrency').value.trim().toUpperCase() || 'USD';
  const note = $('treatNote').value.trim();

  if (!from || !to) { showMsg($('treatMsg'), 'Join a room first.', true); return; }
  if (from === to) { showMsg($('treatMsg'), 'Pick two different people.', true); return; }
  if (!(amount > 0)) { showMsg($('treatMsg'), 'Enter an amount.', true); return; }

  const members = (currentStatus && currentStatus.state && currentStatus.state.lastRoomState && currentStatus.state.lastRoomState.members) || [];
  const toMember = members.find(m => m.id === to);
  const fromMember = members.find(m => m.id === from);
  const res = await sendMsg({ type: 'add_treat', from, fromName: fromMember ? fromMember.name : 'Someone', to, toName: toMember ? toMember.name : 'Friend', amount, currency, note });
  if (res && res.ok) {
    $('treatAmount').value = '';
    $('treatNote').value = '';
    showMsg($('treatMsg'), 'Treat added to the ledger.');
    await refresh();
  } else {
    showMsg($('treatMsg'), (res && res.error) || 'Could not add treat.', true);
  }
});

// Treat actions (delegate)
$('treatList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id;
  if (action === 'toggle-treat') {
    await sendMsg({ type: 'update_treat', treatId: id, status: btn.dataset.status });
    await refresh();
  } else if (action === 'delete-treat') {
    if (confirm('Delete this treat from the ledger?')) {
      await sendMsg({ type: 'delete_treat', treatId: id });
      await refresh();
    }
  }
});

// Live refresh while popup is open
refresh();
setInterval(refresh, 2000);
