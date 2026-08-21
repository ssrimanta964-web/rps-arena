# RPS Arena — Online Multiplayer Rock · Paper · Scissors

A real-time, production-ready multiplayer Rock–Paper–Scissors game.
Node.js + Express serve the app; Socket.io drives every real-time interaction;
the server is fully **authoritative** (the browser can never decide who wins).

---

## 1. Features

**Game modes**
- Quick Match (random opponent matchmaking queue)
- Create a private room (unique, collision-free 5-character code)
- Join a room by code

**Interface**
- Dark "hex-cut" esports UI, mobile-first & responsive (Android + desktop)
- Animated 3‑2‑1‑Go! countdown, versus screen, win/lose/draw reveal
- Confetti burst on victory, screen-shake on defeat

**Player system**
- Nickname + emoji avatar, persisted across reloads (localStorage token)
- Online/offline/reconnecting status indicator (yours and your opponent's)
- Win / loss / draw stats, leaderboard, achievements, daily login streak

**Gameplay**
- Simultaneous, hidden choices — the server never reveals a move until both
  players have chosen (or a player forfeits by move-timeout)
- Server-authoritative result calculation
- Mutual-consent rematch (a new round only starts once **both** players opt in)

**Extras**
- Real-time match chat (HTML-escaped, rate-limited)
- Synthesized sound effects + toggleable background music (Web Audio API —
  no binary audio files required, see §6 to swap in real ones)
- Leaderboard, 9 achievements, daily streak tracking

**Networking & security**
- Reconnection support: a dropped player gets a 30s grace window to rejoin
  their in-progress match from a new connection (survives Wi-Fi/data drops)
- Waiting room while matchmaking / while a private room awaits a second player
- All moves, nicknames and chat text are validated & sanitized server-side
- Room codes are generated with a collision check — duplicates are impossible
- A player can't move twice in a round, move outside the "choosing" phase, or
  submit anything other than `rock` / `paper` / `scissors`

---

## 2. Project structure

```
rps-multiplayer/
├── client/
│   ├── index.html      # all screens (start, menu, waiting, countdown, game, leaderboard, achievements)
│   ├── style.css        # esports visual design + animations, mobile-responsive
│   └── app.js            # Socket.io client, UI/state management, sound engine
├── server/
│   ├── server.js          # Express static server + all Socket.io game logic
│   ├── package.json
│   └── data/               # stats.json is written here at runtime (persisted leaderboard/achievements)
└── README.md
```

---

## 3. Requirements

- Node.js 16 or newer (`node --version`)
- npm (comes with Node)

## 4. Installation

```bash
cd server
npm install
```

This installs the two runtime dependencies: `express` and `socket.io`.

## 5. Running the server

```bash
# from the server/ directory
npm start
```

You should see:

```
RPS Arena server listening on http://localhost:3000
```

Open **http://localhost:3000** in two browser windows (or two devices on the
same network, using your machine's LAN IP instead of `localhost`) to play
against yourself while testing, or share the URL with a friend.

To change the port:

```bash
PORT=8080 npm start
```

For development with auto-restart on file changes:

```bash
npm install        # installs the nodemon devDependency too
npm run dev
```

### Deploying for real players

- Put the server behind a reverse proxy (nginx / Caddy) terminating HTTPS —
  browsers require a secure origin (`wss://`) for Socket.io once you're not
  on `localhost`.
- If you ever run **more than one** server process/instance (for scaling),
  add the [`socket.io Redis adapter`](https://socket.io/docs/v4/redis-adapter/)
  so rooms and matchmaking work across instances, and enable sticky sessions
  at the load balancer. As shipped, this server assumes a single process,
  which is the normal setup for small/medium deployments.

---

## 6. Notes on the "production-ready" data layer

To keep this a clean, dependency-light starter, player stats (wins/losses/
achievements/streaks) are persisted to a single JSON file
(`server/data/stats.json`), keyed by nickname. Rooms, the matchmaking queue,
and in-progress games live in memory. This is genuinely fine for a small
deployment, but for a larger one you'll want to:

- Swap `server/data/stats.json` for a real database (Postgres, MongoDB, or
  Redis) — the `getStats` / `recordRoundResult` / `getLeaderboard` functions
  in `server.js` are the only places that would need to change.
- Add real accounts (the current "nickname is your identity" model is fine
  for a casual game but two people can pick the same nickname).

### Adding real audio files

Sound is currently synthesized in the browser via the Web Audio API (see the
`Sound` object at the top of `client/app.js`) so the game needs zero binary
assets to run. To use real sound files instead, drop `.mp3`/`.ogg` files in a
new `client/assets/sounds/` folder and replace the relevant `tone(...)` calls
with `new Audio('/assets/sounds/your-file.mp3').play()`.

---

## 7. How the important parts work (for reviewers / contributors)

Every function in `server.js` and `client/app.js` has a comment above it
explaining its purpose. A few of the trickier design decisions:

- **Anti-cheat**: the server stores each player's move in `room.moves`
  keyed by their session token and *never* emits it to the opponent until
  both slots are filled (or the per-round timer expires). The client only
  ever displays what the server's `game:round_result` event says happened.
- **Room codes**: `generateRoomCode()` re-rolls on collision against the
  live `rooms` Map, so two rooms can never share a code.
- **Reconnection**: each browser gets a persistent `token` (stored in
  `localStorage`) sent on every socket connection. If a socket disconnects
  mid-match, the player's room slot is marked "disconnected" but kept for
  30 seconds (`RECONNECT_GRACE_MS`); a reconnect with the same token inside
  that window silently restores them into the match.
- **Rematch**: implemented as a small vote set (`room.rematchVotes`) — the
  next round's countdown only begins once both players have opted in, so
  nobody is dragged into a round they didn't agree to.

---

## 8. Android / low-memory optimization

- All animations use only `transform`/`opacity` (GPU-composited — no layout
  or paint thrashing on low-power devices).
- No raster images anywhere — the whole UI is CSS gradients, CSS shapes and
  emoji glyphs, so there's effectively zero image-decoding memory cost.
- The move-timer bar updates via a single `requestAnimationFrame` loop
  driving one element's `transform`, not per-frame DOM writes.
- `backdrop-filter: blur()` is used in exactly one place (the result
  overlay) to avoid GPU overdraw cost on cheaper Android GPUs.
- `prefers-reduced-motion` is respected for accessibility and to cut
  animation cost on devices that request it.

---

## License

MIT — do whatever you like with it.
