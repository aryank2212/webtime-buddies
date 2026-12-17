# Webtime Buddies

A universal browser extension (Manifest V3) that lets you and a friend track web time together, see each other's live activity, compete on daily streaks, and settle bets with a built-in treat counter.

Built to be simple and self-hosted: the extension syncs through a tiny WebSocket server you control.

## Features

- **Webtime tracker** – tracks active time spent on each website (domain) while you're active.
- **Live buddy activity** – see which website everyone in your room has open right now (domain + page title), their browser, and their online status.
- **Browser detector** – detects and shows the browser (Chrome, Edge, Brave, Opera, Vivaldi, Firefox, Safari/unknown) for each user.
- **Incognito support** – the extension is configured with `"incognito": "spanning"` so it can work in incognito windows too. **You must enable it manually** (browsers require this for privacy):  
  `chrome://extensions` → **Webtime Buddies** → **Details** → turn on **Allow in Incognito**.
- **Daily streaks** – for each day, the person who worked more total active time wins the day. Consecutive daily wins build a streak.
- **15-day star reward** – when someone wins 15 days in a row, they earn a ⭐ star (awarded automatically at each 15-day milestone).
- **Treat counter (the bet)** – if someone loses the streak, they owe the other a treat. Log treats in the extension with amount, currency, note, and mark them as paid/owed. The ledger syncs across the room so nobody "forgets".
- **Room-based sync** – share a room code + server URL with your friend to connect.

> **Privacy note:** When tracking is enabled, the extension shares your active tab's domain/title, browser name, incognito status, and active time with people in your room via the server you configure. Only use it with people you trust.

## Project structure

```
webtime-buddies/
├── extension/          # Browser extension (load this as unpacked)
│   ├── manifest.json
│   ├── background.js   # time tracking, browser detection, WebSocket sync
│   ├── popup.html/css/js
│   ├── options.html
│   └── icons/
├── server/             # Tiny sync server (Node.js + ws)
│   ├── package.json
│   ├── server.js
│   └── db.json         # created at runtime (simple JSON persistence)
└── README.md
```

## Setup

### 1. Run the sync server

You need Node.js 18+.

```bash
cd server
npm install
npm start
```

The server listens on `ws://localhost:8787` by default. Set `PORT` to change it:

```bash
PORT=9000 npm start
```

#### Using it with a friend over the internet

For two people on different networks, host the server on a small VPS/cloud VM and expose it over TLS (recommended). Then both users set the server URL to something like:

```
wss://your-domain.example.com
```

You can put it behind Caddy/nginx for HTTPS/WSS. For a quick local-network test, `ws://<your-lan-ip>:8787` works too.

### 2. Install the extension (Chrome / Edge / Brave / Opera / Vivaldi)

1. Open your extensions page:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
   - Opera: `opera://extensions`
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select the `extension/` folder from this project.
5. Pin "Webtime Buddies" to your toolbar.

### 3. Enable incognito tracking (manual step required)

Browsers do **not** allow extensions to force-enable incognito access. This is a browser security/privacy restriction and cannot be bypassed by code.

To allow the extension to detect/track incognito windows:

1. Go to `chrome://extensions` (or your browser's equivalent).
2. Find **Webtime Buddies** → click **Details**.
3. Turn on **Allow in Incognito**.

The manifest already sets `"incognito": "spanning"`, so once you flip that switch it will work in incognito windows and report incognito status to your room.

### 4. Connect with your friend

1. Click the extension icon → **Settings**.
2. Enter your display name.
3. Enter a room code (or click **Generate**) — e.g. `FOCUS-742`.
4. Enter the sync server URL (e.g. `ws://localhost:8787`).
5. Click **Save & connect**.
6. Share the **same room code and server URL** with your friend. They do the same on their browser.

Once both are connected, you'll see each other in the **Buddies** tab with live activity.

## How the streak & bet works

- The extension tracks **active** web time (tab is focused and you’re not idle).
- Each day, the person with the most active time in the room "wins" the day.
- A **streak** is the number of consecutive days you’ve won.
- When your streak reaches **15 days** (and every 15-day milestone), you earn a **⭐ star**.
- **The bet:** if someone loses the streak, they owe the other a treat. Open the **Treats** tab to add it to the ledger (who owes whom, amount, currency, note). Mark it **Paid** when settled.

The treat ledger is shared in the room so both people can see it.

## What gets tracked/shared

When tracking is enabled, the extension shares with your room (via your server):

- Your display name
- Active tab domain and page title
- Browser name (detected locally)
- Whether the active window is incognito
- Active time totals (per day)
- Online/last-seen status

It does **not** send your full browsing history; it reports the currently active tab and accumulated active-time totals. Data is stored in the server's local `db.json`.

## Browser support

- **Chromium-based (supported):** Chrome, Edge, Brave, Opera, Vivaldi, Arc, etc. (Manifest V3).
- **Firefox:** MV3 support differs (background service workers vs. event pages). To adapt for Firefox, the manifest/background would need small adjustments (`browser_specific_settings`, background script format). The core logic is portable.

## Development notes

- The popup auto-refreshes every 2 seconds while open.
- The background service worker reports activity every ~15 seconds and on tab changes.
- Time is counted only when the browser window is focused and the user is not idle (60s idle threshold).
- Server data is persisted to `server/db.json` (simple file DB). For real deployment, swap in a proper database.

## Troubleshooting

- **"Connecting…" forever:** make sure the server is running and the server URL in Settings matches (including `ws://` vs `wss://`).
- **Friend not showing up:** both users must use the exact same room code and server URL.
- **Incognito not tracked:** you must manually enable "Allow in Incognito" on the extension's details page.
- **No time counting:** make sure "Track my web time" is enabled in Settings and the browser window is focused.

## License

MIT (do whatever you want with it).
