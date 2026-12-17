async function load() {
  try {
    const [health, rooms] = await Promise.all([
      fetch('/health').then(r => r.json()),
      fetch('/api/rooms').then(r => r.json())
    ]);
    const status = document.getElementById('serverStatus');
    status.classList.add('online');
    status.innerHTML = '<span class="dot"></span>Server online';
    document.getElementById('serverUrl').textContent = health.wsUrl || 'wss://webtime.redclove.space';
    document.getElementById('version').textContent = health.version || '—';
    document.getElementById('roomCount').textContent = rooms.rooms.length;
    document.getElementById('onlineCount').textContent = rooms.rooms.reduce((sum, room) => sum + room.online, 0);
  } catch {
    document.getElementById('serverStatus').textContent = 'Server offline';
  }
}

document.getElementById('copyUrl').addEventListener('click', async () => {
  const url = document.getElementById('serverUrl').textContent.trim();
  try {
    await navigator.clipboard.writeText(url);
    const btn = document.getElementById('copyUrl');
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy server URL'; }, 1500);
  } catch {}
});

load();
setInterval(load, 10000);
