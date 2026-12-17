// Offscreen document: plays notification sounds, since MV3 service workers cannot play audio.
chrome.runtime.onMessage.addListener(msg => {
  if (msg.type !== 'play-sound') return;
  const audio = new Audio(chrome.runtime.getURL(msg.src));
  audio.play().catch(() => {});
});
