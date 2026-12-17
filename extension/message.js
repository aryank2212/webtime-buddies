const $ = id => document.getElementById(id);

(async () => {
  try {
    const { incomingMessage } = await chrome.storage.local.get('incomingMessage');
    if (incomingMessage) {
      $('from').textContent = `Message from ${incomingMessage.from}`;
      $('text').textContent = incomingMessage.text;
    }
  } catch {}
})();

$('close').addEventListener('click', () => window.close());
setTimeout(() => window.close(), 30000);
