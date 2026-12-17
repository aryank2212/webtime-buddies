const $ = id => document.getElementById(id);
const tabs = Array.from(document.querySelectorAll('.tab'));
const panels = Array.from(document.querySelectorAll('.panel'));
let status = null;
let fetchedAt = Date.now();
let updateDismissed = false;

function fmtDuration(ms) {
  const total = Math.max(0, Math.floor((ms || 0) / 60000));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function fmtClock(ms) {
  const t = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = String(Math.floor(t / 3600)).padStart(2, '0');
  const m = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
  const sec = String(t % 60).padStart(2, '0');
  return `${h}:${m}:${sec}`;
}

function avatarColor(seed) {
  let h = 0;
  for (const c of String(seed || '')) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 38% 38%)`;
}

function fmtAgo(ts) {
  if (!ts) return 'never';
  const d = Date.now() - ts;
  if (d < 15000) return 'now';
  if (d < 60000) return `${Math.floor(d / 1000)}s ago`;
  if (d < 3600000) return `${Math.floor(d / 60000)}m ago`;
  if (d < 86400000) return `${Math.floor(d / 3600000)}h ago`;
  return `${Math.floor(d / 86400000)}d ago`;
}

function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
    ' ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

// Smoothly rolls a number/duration text instead of snapping.
function bump(el, text) {
  if (el.textContent === text) return;
  const first = el.textContent === '' || el.dataset.ready !== '1';
  el.textContent = text;
  el.dataset.ready = '1';
  if (first) return;
  el.classList.remove('bump');
  void el.offsetWidth;
  el.classList.add('bump');
}

function esc(str) {
  return String(str || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}

// Skip identical re-renders so entrance animations don't replay on every refresh.
function setHtml(el, html) {
  if (el.dataset.html === html) return;
  el.dataset.html = html;
  el.innerHTML = html;
}

function setOptions(el, html) {
  if (el.dataset.html === html) return;
  el.dataset.html = html;
  el.innerHTML = html;
}

function initial(name) {
  const n = String(name || '?').trim();
  return n ? n[0].toUpperCase() : '?';
}

function msg(el, text, error = false) {
  el.textContent = text;
  el.className = 'msg' + (error ? ' error' : '');
  if (text) setTimeout(() => { if (el.textContent === text) el.textContent = ''; }, 3000);
}

function send(message) {
  return chrome.runtime.sendMessage(message);
}

let tabIndex = 0;
function moveIndicator() {
  const active = document.querySelector('.tab.active');
  const ind = $('dockIndicator');
  if (!active || !ind) return;
  ind.style.width = `${active.offsetWidth}px`;
  ind.style.transform = `translateX(${active.offsetLeft}px)`;
}

function switchTab(name) {
  const idx = tabs.findIndex(t => t.dataset.tab === name);
  const dir = idx >= tabIndex ? 1 : -1;
  tabIndex = idx;
  document.documentElement.style.setProperty('--dir', dir);
  tabs.forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  panels.forEach(p => {
    const on = p.id === `tab-${name}`;
    p.classList.remove('active');
    if (on) { void p.offsetWidth; p.classList.add('active'); }
  });
  moveIndicator();
}

tabs.forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));

function browserLabel() {
  const ua = navigator.userAgent || '';
  if (ua.includes('Edg/')) return 'Edge';
  if (ua.includes('OPR/')) return 'Opera';
  if (ua.includes('Firefox/')) return 'Firefox';
  if (ua.includes('Chrome/')) return 'Chrome';
  if (ua.includes('Safari/')) return 'Safari';
  return 'Browser';
}

function renderUpdate(info) {
  const banner = $('updateBanner');
  const show = !!(info && !updateDismissed);
  banner.hidden = !show;
  if (!show) return;
  const s = status && status.state;
  $('updateTitle').textContent = `Update ${info.version}`;
  $('updateText').textContent = s && s.updateError
    ? `Download failed: ${s.updateError}`
    : 'Installs itself and reloads.';
}

function render(data) {
  status = data;
  fetchedAt = Date.now();
  const s = data.state;
  const room = s.lastRoomState;
  const me = room ? (room.members || []).find(m => m.id === s.userId) : null;
  const connected = !!(s.wsReady && room);

  $('statusText').textContent = connected ? 'Live' : (s.lastError ? 'Connection issue' : (s.roomCode ? 'Connecting…' : 'No room'));
  $('statusText').title = s.lastError || '';
  $('statusText').className = 'status ' + (connected ? 'online' : (s.roomCode ? 'pending' : ''));
  $('meName').textContent = s.name || 'Me';
  const hero = $('hero');
  hero.classList.toggle('studying', !!s.studying);
  hero.classList.toggle('idle', !!s.studying && !s.counting);
  $('heroLabel').textContent = s.studying ? (s.counting ? 'Studying' : 'Paused — away or in another app') : 'Ready to focus?';
  $('studyBtn').textContent = s.studying ? 'Stop studying' : 'Start studying';
  $('timer').textContent = fmtClock(localToday(s));
  $('sessionTime').textContent = s.studying ? fmtDuration(sessionNow()) : '—';
  const site = s.current && s.current.domain;
  $('currentSite').textContent = !s.studying
    ? 'Nothing is tracked or shared right now.'
    : (s.current && s.current.incognito ? 'Private window: not recorded' : (site || 'Counting study time'));
  const share = $('shareToggle');
  if (document.activeElement !== share) share.checked = s.shareActivity !== false;
  $('shareHint').textContent = s.shareActivity === false
    ? 'Buddies only see that you are studying.'
    : 'Only the website name, never the page or title.';
  bump($('myStreak'), String(me ? (me.streak || 0) : 0));
  bump($('myStars'), String(me ? (me.stars || 0) : 0));
  bump($('roomCount'), String(room ? room.members.length : 0));
  $('footSync').textContent = s.lastSyncAt ? `Synced ${fmtAgo(s.lastSyncAt)}` : 'Not synced';
  $('footBrowser').textContent = browserLabel();

  renderUpdate(s.updateAvailable);
  renderBuddies(s, room);
  renderMessageTargets(s, room);
  renderStreaks(s, room);
  renderTreats(s, room);
  renderSettings(s);
}

function sessionNow() {
  const s = status && status.state;
  if (!s || !s.studying) return 0;
  return s.sessionMs + (s.counting ? Date.now() - fetchedAt : 0);
}

function localToday(s) {
  const key = todayKey();
  const base = (s.localTotals && s.localTotals[key] && s.localTotals[key].totalMs) || 0;
  return base + (s.studying && s.counting ? Date.now() - fetchedAt : 0);
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function renderBuddies(s, room) {
  const box = $('buddiesList');
  if (!room || !room.members.length) {
    setHtml(box, '<div class="empty">Set a room code in Settings.</div>');
    return;
  }
  setHtml(box, [...room.members].sort((a, b) => (b.todayMs || 0) - (a.todayMs || 0)).map(m => {
    const me = m.id === s.userId;
    const domain = m.current && m.current.domain;
    const live = !!m.studying;
    const state = live ? 'Studying' : (m.online ? 'Online' : `Seen ${fmtAgo(m.lastSeen)}`);
    // Buddy-supplied text: only link plain hostnames, never anything else.
    const site = live && domain && /^[a-z0-9.-]+$/i.test(domain)
      ? `<a class="site-link" href="https://${esc(domain)}" target="_blank" rel="noopener noreferrer" title="Open ${esc(domain)}">${esc(domain)}<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg></a>`
      : '';
    return `
      <div class="item ${me ? 'me' : ''}">
        <div class="item-head">
          <div class="who"><span class="avatar ${live ? 'live' : ''}" style="background:${avatarColor(m.id)}">${esc(initial(m.name))}</span><div>
            <strong>${esc(m.name || 'Anonymous')}${me ? ' (you)' : ''}</strong>
            <small class="${live ? 'on' : ''}">${state}</small>
            ${site}
          </div></div>
          <strong class="time">${fmtDuration(m.todayMs || 0)}</strong>
        </div>
      </div>`;
  }).join(''));
}

function renderMessageTargets(s, room) {
  const sel = $('messageTo');
  const prev = sel.value;
  const others = ((room && room.members) || []).filter(m => m.id !== s.userId);
  setOptions(sel, ['<option value="all">Everyone</option>']
    .concat(others.map(m => `<option value="${esc(m.id)}">${esc(m.name || 'Anonymous')}</option>`))
    .join(''));
  if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
}

function renderStreaks(s, room) {
  const box = $('streakList');
  if (!room || !room.members.length) {
    setHtml(box, '<div class="empty">No room data yet.</div>');
    return;
  }
  setHtml(box, [...room.members]
    .sort((a, b) => (b.streak || 0) - (a.streak || 0) || (b.todayMs || 0) - (a.todayMs || 0))
    .map((m, i) => `
      <div class="item streak ${i === 0 && m.streak ? 'leader' : ''}">
        <div class="rank">${i + 1}</div>
        <div class="grow"><strong>${esc(m.name || 'Anonymous')}${m.id === s.userId ? ' (you)' : ''}</strong><small>${fmtDuration(m.todayMs || 0)} studied today</small></div>
        <div class="right"><strong>${m.streak || 0}d</strong><small>${m.stars ? `${m.stars} star${m.stars === 1 ? '' : 's'}` : ''}</small></div>
      </div>`).join(''));
}

function money(amount, currency) {
  const n = Number(amount) || 0;
  const cur = String(currency || 'USD').toUpperCase();
  const symbols = { USD: '$', EUR: '€', GBP: '£', INR: '₹', JPY: '¥' };
  const value = n % 1 ? n.toFixed(2) : String(n);
  return symbols[cur] ? `${symbols[cur]}${value}` : `${value} ${cur}`;
}

function renderTreats(s, room) {
  const members = (room && room.members) || [];
  const treats = (room && room.treats) || [];
  const from = $('treatFrom');
  const to = $('treatTo');
  const prevFrom = from.value;
  const prevTo = to.value;
  const options = members.length
    ? members.map(m => `<option value="${esc(m.id)}">${esc(m.name || 'Anonymous')}${m.id === s.userId ? ' (you)' : ''}</option>`).join('')
    : '<option value="">Join a room</option>';
  setOptions(from, options);
  setOptions(to, options);
  if (members.length) {
    from.value = members.some(m => m.id === prevFrom) ? prevFrom : s.userId;
    const other = members.find(m => m.id !== s.userId);
    to.value = members.some(m => m.id === prevTo) ? prevTo : (other ? other.id : s.userId);
  }

  let owe = 0;
  let owed = 0;
  let cur = 'USD';
  for (const t of treats) {
    if (t.status !== 'owed') continue;
    cur = t.currency || cur;
    if (t.from === s.userId) owe += Number(t.amount) || 0;
    if (t.to === s.userId) owed += Number(t.amount) || 0;
  }
  $('youOwe').textContent = money(owe, cur);
  $('owedToYou').textContent = money(owed, cur);

  const box = $('treatList');
  if (!treats.length) {
    setHtml(box, '<div class="empty">No treats yet.</div>');
    return;
  }
  setHtml(box, treats.map(t => `
    <div class="item treat ${t.status === 'paid' ? 'paid' : ''}">
      <div class="item-head">
        <strong>${esc(t.fromName || 'Someone')} → ${esc(t.toName || 'Someone')}</strong>
        <strong class="time">${money(t.amount, t.currency)}</strong>
      </div>
      ${t.note ? `<small>${esc(t.note)}</small>` : ''}
      <div class="tags">
        <span>${fmtDate(t.createdAt)}</span>
        <span class="${t.status === 'paid' ? 'on' : ''}">${t.status}</span>
        <button class="link" data-action="toggle" data-id="${esc(t.id)}" data-status="${t.status === 'paid' ? 'owed' : 'paid'}">${t.status === 'paid' ? 'Undo' : 'Paid'}</button>
        <button class="link danger" data-action="delete" data-id="${esc(t.id)}">Delete</button>
      </div>
    </div>`).join(''));
}

function renderSettings(s) {
  const active = document.activeElement;
  if (active !== $('nameInput')) $('nameInput').value = s.name || '';
  if (active !== $('roomInput')) $('roomInput').value = s.roomCode || '';
}

async function refresh() {
  try {
    const data = await send({ type: 'get_status' });
    if (data && data.ok) render(data);
  } catch {}
}

$('settingsForm').addEventListener('submit', async e => {
  e.preventDefault();
  const res = await send({
    type: 'save_settings',
    name: $('nameInput').value.trim() || 'Me',
    roomCode: $('roomInput').value.trim().toUpperCase()
  });
  msg($('settingsMsg'), res && res.ok ? 'Saved.' : (res && res.error) || 'Could not save.', !(res && res.ok));
  await refresh();
});

$('genRoomBtn').addEventListener('click', () => {
  // Room codes are the only thing keeping strangers out, so make them hard to guess.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const code = Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
  $('roomInput').value = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
});

$('studyBtn').addEventListener('click', async () => {
  const btn = $('studyBtn');
  btn.disabled = true;
  await send({ type: status && status.state.studying ? 'stop_study' : 'start_study' });
  btn.disabled = false;
  await refresh();
});

$('shareToggle').addEventListener('change', async e => {
  await send({ type: 'set_share', value: e.target.checked });
  await refresh();
});

$('syncNowBtn').addEventListener('click', async () => {
  $('syncNowBtn').textContent = 'Syncing…';
  await send({ type: 'sync_now' });
  await refresh();
  $('syncNowBtn').textContent = 'Sync';
  msg($('settingsMsg'), 'Synced.');
});

$('installUpdateBtn').addEventListener('click', async () => {
  const btn = $('installUpdateBtn');
  btn.disabled = true;
  btn.textContent = 'Updating…';
  const res = await send({ type: 'apply_update' });
  if (res && res.ok) {
    $('updateText').textContent = 'Installed. Reloading…';
    return;
  }
  btn.disabled = false;
  btn.textContent = 'Update now';
  if (res && res.needSetup) {
    // Picking the folder needs a full page; a popup closes when the picker opens.
    chrome.tabs.create({ url: chrome.runtime.getURL('update.html') });
    window.close();
    return;
  }
  const error = (res && res.error) || 'Could not update';
  $('updateText').textContent = `Update failed: ${error}`;
  msg($('settingsMsg'), error, true);
});

$('dismissUpdateBtn').addEventListener('click', () => {
  updateDismissed = true;
  renderUpdate(status && status.state.updateAvailable);
});

$('messageForm').addEventListener('submit', async e => {
  e.preventDefault();
  const text = $('messageText').value.trim();
  if (!text) {
    msg($('messageMsg'), 'Type a message first.', true);
    return;
  }
  const res = await send({ type: 'send_message', to: $('messageTo').value, text });
  if (res && res.ok) $('messageText').value = '';
  msg($('messageMsg'), res && res.ok ? 'Sent.' : (res && res.error) || 'Could not send.', !(res && res.ok));
});

$('treatForm').addEventListener('submit', async e => {
  e.preventDefault();
  const from = $('treatFrom').value;
  const to = $('treatTo').value;
  const amount = parseFloat($('treatAmount').value);
  if (!from || !to || from === to || !(amount > 0)) {
    msg($('treatMsg'), 'Pick two people and an amount.', true);
    return;
  }
  const members = (status && status.state.lastRoomState && status.state.lastRoomState.members) || [];
  const res = await send({
    type: 'add_treat',
    from,
    fromName: (members.find(m => m.id === from) || {}).name || 'Someone',
    to,
    toName: (members.find(m => m.id === to) || {}).name || 'Someone',
    amount,
    currency: $('treatCurrency').value.trim().toUpperCase() || 'USD',
    note: $('treatNote').value.trim()
  });
  if (res && res.ok) {
    $('treatAmount').value = '';
    $('treatNote').value = '';
  }
  msg($('treatMsg'), res && res.ok ? 'Added.' : (res && res.error) || 'Could not add.', !(res && res.ok));
  await refresh();
});

$('treatList').addEventListener('click', async e => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  if (btn.dataset.action === 'toggle') {
    await send({ type: 'update_treat', treatId: btn.dataset.id, status: btn.dataset.status });
  } else if (btn.dataset.action === 'delete') {
    await send({ type: 'delete_treat', treatId: btn.dataset.id });
  }
  await refresh();
});

(async () => {
  try { await send({ type: 'check_update', silent: true }); } catch {}
  await refresh();
})();
setInterval(refresh, 3000);
setInterval(() => {
  if (!status || !status.state.studying) return;
  $('timer').textContent = fmtClock(localToday(status.state));
  $('sessionTime').textContent = fmtDuration(sessionNow());
}, 1000);

// Press ripple on anything tappable
document.addEventListener('pointerdown', e => {
  const host = e.target.closest('.btn, .cta, .tab, .privacy');
  if (!host || host.disabled) return;
  const r = host.getBoundingClientRect();
  const size = Math.max(r.width, r.height) * 1.6;
  const dot = document.createElement('span');
  dot.className = 'ripple';
  dot.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
  host.appendChild(dot);
  dot.addEventListener('animationend', () => dot.remove());
});

// Light that follows the cursor across glass
document.addEventListener('pointermove', e => {
  const el = e.target.closest('.glass, .item');
  if (!el) return;
  const r = el.getBoundingClientRect();
  el.style.setProperty('--mx', `${e.clientX - r.left}px`);
  el.style.setProperty('--my', `${e.clientY - r.top}px`);
});

// Start/stop: ring pulse from the button + label swap
$('studyBtn').addEventListener('click', () => {
  const hero = $('hero');
  hero.classList.remove('flash');
  void hero.offsetWidth;
  hero.classList.add('flash');
});

// Send button: morph to a check
$('messageForm').addEventListener('submit', () => {
  const btn = $('messageForm').querySelector('button[type="submit"]');
  setTimeout(() => {
    if ($('messageText').value) return; // not sent
    btn.classList.add('sent');
    btn.dataset.label = btn.dataset.label || btn.textContent;
    btn.textContent = 'Sent ✓';
    setTimeout(() => { btn.classList.remove('sent'); btn.textContent = btn.dataset.label; }, 1600);
  }, 250);
});

requestAnimationFrame(() => requestAnimationFrame(moveIndicator));
