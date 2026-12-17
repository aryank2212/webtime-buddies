// Self-updater for the unpacked extension.
//
// Browsers never let an extension rewrite its own files, with one exception: a folder the user
// has explicitly shared through the File System Access API. The user picks the extension folder
// once; after that this module can download the newest files from GitHub straight into it and
// the extension reloads itself.
const REPO = 'aryank2212/webtime-buddies';
const BRANCH = 'main';
const PREFIX = 'extension/';
const DB_NAME = 'wtb-updater';
const STORE = 'kv';
const KEY = 'extensionDir';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getHandle() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).get(KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function saveHandle(handle) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    if (handle) tx.objectStore(STORE).put(handle, KEY); else tx.objectStore(STORE).delete(KEY);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// True when we may write to the folder. With request=true this may show a browser prompt
// (only allowed from a click).
export async function hasAccess(handle, request = false) {
  if (!handle) return false;
  const opts = { mode: 'readwrite' };
  try {
    let state = await handle.queryPermission(opts);
    if (state !== 'granted' && request) state = await handle.requestPermission(opts);
    return state === 'granted';
  } catch {
    return false;
  }
}

// Make sure the chosen folder really is this extension's folder.
export async function verifyFolder(handle, expectedName) {
  const file = await (await handle.getFileHandle('manifest.json')).getFile();
  const manifest = JSON.parse(await file.text());
  if (manifest.name !== expectedName) throw new Error('That folder is not the Webtime Buddies extension folder.');
  return manifest.version;
}

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } });
  if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
  return res.json();
}

async function writeFile(root, relPath, data) {
  const parts = relPath.split('/');
  const name = parts.pop();
  let dir = root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
  const file = await dir.getFileHandle(name, { create: true });
  const out = await file.createWritable();
  await out.write(data);
  await out.close();
}

// Downloads the newest extension files and writes them into the folder. Returns the new version.
// Everything is downloaded before anything is written, and manifest.json is written last, so a
// failed download never leaves a half-updated extension.
function isNewer(a, b) {
  const parse = v => String(v || '0').split('.').map(n => parseInt(n, 10) || 0);
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

export async function applyUpdate(handle, installedVersion) {
  const commit = await getJson(`https://api.github.com/repos/${REPO}/commits/${BRANCH}`);
  const tree = await getJson(`https://api.github.com/repos/${REPO}/git/trees/${commit.sha}?recursive=1`);
  if (tree.truncated) throw new Error('GitHub file list was cut off');
  const entries = tree.tree.filter(e => e.type === 'blob' && e.path.startsWith(PREFIX));
  if (!entries.some(e => e.path === `${PREFIX}manifest.json`)) throw new Error('No extension found on GitHub');

  const files = [];
  for (const entry of entries) {
    // Pinned to the commit, so a stale CDN copy can never mix versions.
    const res = await fetch(`https://raw.githubusercontent.com/${REPO}/${commit.sha}/${entry.path}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`Could not download ${entry.path} (${res.status})`);
    const data = await res.arrayBuffer();
    if (!data.byteLength) throw new Error(`${entry.path} came back empty`);
    files.push({ path: entry.path.slice(PREFIX.length), data });
  }
  const remote = JSON.parse(new TextDecoder().decode(files.find(f => f.path === 'manifest.json').data)).version;
  if (installedVersion && !isNewer(remote, installedVersion)) throw new Error('Already up to date');
  files.sort((a, b) => (a.path === 'manifest.json') - (b.path === 'manifest.json'));

  for (const file of files) await writeFile(handle, file.path, file.data);
  const manifest = files.find(f => f.path === 'manifest.json');
  return JSON.parse(new TextDecoder().decode(manifest.data)).version;
}
