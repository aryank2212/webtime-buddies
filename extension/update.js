import { getHandle, saveHandle, hasAccess, verifyFolder, applyUpdate } from './updater.js';

const $ = id => document.getElementById(id);
const EXT_NAME = chrome.runtime.getManifest().name;

function say(text, error = false) {
  $('status').textContent = text;
  $('status').className = 'status' + (error ? ' error' : '');
}

async function refresh() {
  $('vNow').textContent = chrome.runtime.getManifest().version;
  const handle = await getHandle();
  const { updateAvailable } = await chrome.storage.local.get('updateAvailable');
  $('vNew').textContent = updateAvailable ? updateAvailable.version : 'up to date';
  $('setup').hidden = !!handle;
  $('lead').textContent = handle
    ? 'Ready. The extension will download the new files and reload itself.'
    : 'Browsers can’t replace an extension’s files on their own, so give it access to its folder once.';
  $('go').textContent = handle ? 'Update now' : 'Choose extension folder';
}

async function run() {
  $('go').disabled = true;
  try {
    let handle = await getHandle();
    if (!handle) {
      say('Pick the extension folder…');
      handle = await showDirectoryPicker({ id: 'wtb-extension', mode: 'readwrite' });
      await verifyFolder(handle, EXT_NAME);
      await saveHandle(handle);
    }
    if (!(await hasAccess(handle, true))) throw new Error('Access to the folder was not allowed.');
    await verifyFolder(handle, EXT_NAME);
    say('Downloading the latest version…');
    const version = await applyUpdate(handle, chrome.runtime.getManifest().version);
    await chrome.storage.local.set({ updateAvailable: null, justUpdated: version });
    say(`Updated to ${version}. Reloading…`);
    setTimeout(() => chrome.runtime.reload(), 700);
  } catch (err) {
    if (err && err.name === 'AbortError') say('');
    else say(err && err.message ? err.message : String(err), true);
    $('go').disabled = false;
    await refresh();
  }
}

$('go').addEventListener('click', run);
refresh();
