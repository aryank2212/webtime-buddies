# Webtime Buddies

Track focus time together, see live activity, build daily streaks, and settle bets with a shared treat ledger.

## Hosted server

Site and sync endpoint: `https://webtime.redclove.space`

The backend runs 24/7 as a systemd user service with `Restart=always` and is enabled at boot. The extension ships with the hosted WebSocket URL (`wss://webtime.redclove.space`) pre-filled, so no local server is needed.

## Install

1. Download the extension ZIP from `https://webtime.redclove.space/api/extension/latest.zip`.
2. Open `chrome://extensions`, enable Developer mode, and drag the ZIP onto the page.
3. Open the popup, set your name and a room code, and share the room code with your friend.

The extension checks for updates automatically every 6 hours. When a new version is available it downloads the ZIP into your Downloads folder; drag it onto `chrome://extensions` to install. Browsers do not allow unpacked extensions to replace their own files silently.

For incognito tracking, enable **Allow in Incognito** on the extension details page.

## Local development

```bash
cd server
npm install
npm start
```

Endpoints:

- `/` — hosted site
- `/health` — health check
- `/api/config` — hosted server configuration
- `/api/rooms` — room summary
- `/api/extension/update` — update metadata
- `/api/extension/latest.zip` — current extension package

Set `PORT`, `HOST`, or `PUBLIC_URL` via environment variables if needed.

## Messages

Open the **Buddies** tab, pick a buddy (or Everyone), type a message and send. It pops up in a small window on their screen with a notification and a sound (`extension/sounds/message.mp4`; replace this file to change the sound). Messages are relayed live by the server and are not stored. The hosted server must be running the version of `server/server.js` that handles `message`.

## Updates

The extension checks `extension/manifest.json` on the `main` branch of this repo every 6 hours and on popup open. The update banner only appears when the version on GitHub is newer than the installed one. A GitHub Action rebuilds `dist/webtime-buddies.zip` whenever `extension/**` changes on `main`; the banner's Download button fetches that ZIP. To ship an update: bump `version` in `extension/manifest.json`, push to `main`, then drag the downloaded ZIP onto `chrome://extensions`.

## Studying and privacy

- Time is only counted between **Start studying** and **Stop studying**, while the browser is focused and you are not idle. Nothing is tracked or shared outside a session.
- Buddies see that you are studying, your counted time and, if **Show my live site** is on, the website name only. Never the full URL, the page title, or anything from a private window.
- Room codes are the only thing keeping strangers out. Use the Generate button for a long random code and do not share it publicly. The server no longer lists room codes anywhere.
- The extension no longer asks for access to all sites.

## Self-updating

After a one-time setup the extension updates itself. When a newer version is on GitHub, tap **Update now** in the popup (or it happens automatically once set up). The first time, a page asks you to pick the folder you loaded the extension from and to allow editing. The extension then downloads the new files from GitHub straight into that folder and reloads itself. If you skip the setup, the ZIP download still works.
