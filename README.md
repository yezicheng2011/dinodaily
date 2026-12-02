# DinoDaily

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

A Chrome Dino–style endless runner with shared leaderboards: **Today**, **This Week**, and **All-Time**. Play the **Daily Challenge** (everyone gets the same date-seeded course) or **Classic Random**, race a translucent ghost of today’s #1, and post a score from the browser.

**Live site:** <https://dinodaily.org/>  
(`www.dinodaily.org` redirects there.)

The npm package name is `chrome-dino-leaderboard`. The stack is a single-page game (`index.html`) and a zero-dependency Node.js server (`server.js`). Start it with `npm start` or `node server.js`.

## Features

- **Daily Challenge** — a deterministic obstacle course seeded by the calendar date, so every player runs the same map that day
- **Classic Random** — the familiar endless mode with a new layout each run
- **Leaderboards** — Today, This Week (Monday–Sunday), and All-Time, ranked by each player’s best score
- **Ghost race** — in Daily Challenge, optionally run against a live replay of today’s champion
- **Player profile** — nickname (up to 20 characters) and a region flag; the score is submitted automatically when a run ends
- **Quality-of-life** — jump/duck controls (keyboard or tap), sound on/off, fullscreen, night mode, and **Share Score** (copies a short result to the clipboard)
- **Anti-cheat on the server** — one-time session tokens, a duration plausibility check, and a per-IP rate limit (30 score posts per minute)
- **Local Mode** — open `index.html` with no server; the game falls back to `localStorage` for scores and ghosts

## Requirements

- [Node.js](https://nodejs.org/) 18 or later

There are no npm package dependencies. The server uses only the Node.js standard library (`http`, `fs`, `path`, and `crypto`).

## Quick start

```bash
git clone https://github.com/yezicheng2011/dinodaily.git
cd dinodaily
npm start
# or: node server.js
```

Then open <http://localhost:3000/>. The server listens on port **3000** by default, on all interfaces (`0.0.0.0`).

To try the game with no backend, open `index.html` directly in a browser. The status pill will show Local Mode, and leaderboards are kept only in that browser.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | TCP port |
| `HOST` | `0.0.0.0` | Bind address |
| `ALLOW_DIRECT_POST` | unset | If set to `1`, score posts do not require a session. **Development only** — this turns off session anti-cheat. Do not set it in production. |

Change the port for a local run:

```bash
PORT=8080 node server.js
```

### Running behind a reverse proxy

In production, bind the Node process to loopback and put TLS and the public hostname on a reverse proxy (nginx, Caddy, or similar) in front of it:

```bash
HOST=127.0.0.1 PORT=3000 node server.js
```

Point the proxy at `http://127.0.0.1:3000`. The server already reads `X-Forwarded-For` when applying the per-IP rate limit, so the proxy should pass the client address in that header.

Do **not** set `ALLOW_DIRECT_POST=1` on a public deployment.

## Controls

| Action | Input |
|---|---|
| Start / jump | <kbd>Space</kbd>, <kbd>↑</kbd>, <kbd>W</kbd>, or click / tap the canvas (short press = small jump, hold = high jump) |
| Duck / air drop | <kbd>↓</kbd> or <kbd>S</kbd> |
| Restart after a crash | <kbd>Space</kbd>, <kbd>↑</kbd>, <kbd>Enter</kbd>, or the restart icon |
| Sound / fullscreen | Buttons in the top-right |
| Mode / ghost | **Daily Challenge** or **Classic Random**, and **Ghost: ON/OFF**, above the canvas |
| Share | **Share Score** after a run, copies a short result to the clipboard |

## HTTP API

Default base URL when you run `server.js`: `http://localhost:3000`.

The game talks to the same origin automatically. To point a locally opened `index.html` at a server, use a query parameter or the JS API:

```text
index.html?api=http://localhost:3000
```

```js
window.DinoAPI.setBaseUrl("http://localhost:3000")
```

### Endpoints

**`POST /api/sessions/start`** — issue a one-time anti-cheat session for a run. The game calls this when a run starts.

```json
{ "ok": true, "sessionId": "…", "startedAt": 1733116800000 }
```

**`POST /api/scores`** — submit a score. Send JSON:

```json
{
  "name": "Alice",
  "score": 1234,
  "country": "US",
  "mode": "daily",
  "sessionId": "<from /api/sessions/start>",
  "ghost": [[distance, y, ducking], ...]
}
```

`name` is required (max 20 characters). `score` must be an integer from 0 to 99999. `country` is one of `GLOBAL`, `US`, `CN`, `TW`, `HK`, `JP`, `KR`, `SG`, `GB`, `DE`, `FR`, `CA`, `AU`, `BR`, or `IN`; anything else is stored as `GLOBAL`. `mode` is `daily` or `classic` (any other value is treated as `daily`). `ghost` is optional and is stored only when the run is a new Daily Challenge best for that date.

The response includes the saved `entry` plus `todayRank`, `weekRank`, `totalRank`, and the corresponding best scores. With session checks enabled (the default), a missing or already-used `sessionId` is rejected, and a score that is implausibly high for the elapsed session time is rejected.

**`GET /api/leaderboard/today?limit=20`** — today’s board (best score per player). Optional `date=YYYY-MM-DD` selects another day. `limit` is clamped to 1–100 (default 20).

**`GET /api/leaderboard/week?limit=20`** — this week’s board, Monday through Sunday.

**`GET /api/leaderboard/total?limit=20`** — all-time board (best score per player overall).

**`GET /api/ghost/today?date=YYYY-MM-DD`** — the current Daily Challenge champion’s replay frames for that date (defaults to today).

**`GET /api/stats`** — run counts and unique-player counts for today, this week, and all time.

**`GET /api/health`** — liveness check. Includes today’s date and whether session anti-cheat is enabled.

### Frontend helper

`window.DinoAPI` is available in the page (and falls back to `localStorage` when the server is unreachable):

```js
const sess = await window.DinoAPI.startSession()
await window.DinoAPI.submitScore("Alice", 1520, {
  country: "US",
  mode: "daily",
  sessionId: sess?.sessionId,
})
await window.DinoAPI.getTodayLeaderboard(20)
await window.DinoAPI.getWeekLeaderboard(20)
await window.DinoAPI.getTotalLeaderboard(20)
await window.DinoAPI.getTodayGhost()
```

## Data files

The server creates these files in the project directory on first use. They are not part of the repository.

| File | Contents |
|---|---|
| `scores.json` | Submitted runs |
| `ghosts.json` | Daily Challenge champion replays, keyed by date |

Writes go through a temporary file and an atomic rename. To reset the server-side boards, stop the process and delete those two files. In Local Mode, clear the browser data with:

```js
localStorage.removeItem("chrome_dino_scores_v1")
localStorage.removeItem("chrome_dino_ghosts_v1")
```

## Project layout

```text
index.html      Game UI, canvas runner, and window.DinoAPI
server.js       HTTP server, leaderboards, sessions, and static hosting of index.html
package.json    Start script (no runtime dependencies)
LICENSE         Apache License 2.0
NOTICE          Copyright notice
```

## License

Copyright 2026 daniel.ye叶子诚. Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).

The game is an original browser implementation in the style of the offline dinosaur runner in Google Chrome; this repository does not include Chromium source.
