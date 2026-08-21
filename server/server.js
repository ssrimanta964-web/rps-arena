/**
 * ============================================================================
 *  ROCK · PAPER · SCISSORS — MULTIPLAYER ARENA SERVER
 * ============================================================================
 * Express serves the static client. Socket.io drives all real-time play.
 *
 * WHY THE SERVER IS "AUTHORITATIVE"
 * A client can be modified by anyone (browser dev tools, a patched app, etc).
 * If the browser decided who won, a cheater could always report a win.
 * So every rule that matters — what a valid move is, who wins a round,
 * what a player's stats are — is decided ONLY here, on the server, and the
 * client is treated only as a place to *display* what the server says
 * happened. This single idea (never trust the client) is the backbone of
 * the anti-cheat design described throughout this file.
 *
 * DATA MODEL (all in-memory, backed by one JSON file for stats)
 *   sessions   : reconnectToken -> Session   (a *person*, survives reloads)
 *   rooms      : roomCode       -> Room      (a *match* between two people)
 *   queue      : [socketId...]               (quick-match waiting line)
 *   statsStore : nicknameKey    -> PlayerStats (persisted to disk)
 *
 * For a real production deployment you would swap the JSON file for a
 * database (Postgres/Mongo/Redis) and add real accounts — see README.
 * ============================================================================
 */

'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

// ----------------------------------------------------------------------------
// App / server bootstrap
// ----------------------------------------------------------------------------
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  // Keep connections alive across brief network blips (mobile data / wifi
  // handoffs on Android are common) instead of instantly declaring a
  // disconnect. Combined with our own reconnection-grace logic below, this
  // makes the "reconnection support" requirement resilient in practice.
  pingInterval: 10000,
  pingTimeout: 20000,
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;
const CLIENT_DIR = path.join(__dirname, '..', 'client');
const STATS_FILE = path.join(__dirname, 'data', 'stats.json');

app.use(express.static(CLIENT_DIR));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: 0 }));
// Any unknown route falls back to the SPA shell.
app.get('*', (_req, res) => res.sendFile(path.join(CLIENT_DIR, 'index.html')));

// ----------------------------------------------------------------------------
// Constants / tunables
// ----------------------------------------------------------------------------
const MOVES = new Set(['rock', 'paper', 'scissors']);
const BEATS = { rock: 'scissors', paper: 'rock', scissors: 'paper' };

const ROOM_CODE_LENGTH = 5;
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I ambiguity
const RECONNECT_GRACE_MS = 30000;      // how long a slot is held for a dropped player
const ROUND_COUNTDOWN_S = 3;           // 3, 2, 1, Go!
const MOVE_TIME_LIMIT_MS = 12000;      // forfeit-by-timeout window per round
const CHAT_MIN_INTERVAL_MS = 400;      // basic chat rate-limit
const MAX_NICKNAME_LEN = 16;
const MAX_CHAT_LEN = 200;

const ACHIEVEMENTS = [
  { id: 'first_blood', name: 'First Blood', desc: 'Win your first match', check: s => s.wins >= 1 },
  { id: 'five_wins', name: 'Contender', desc: 'Win 5 matches', check: s => s.wins >= 5 },
  { id: 'rps_master', name: 'RPS Master', desc: 'Win 25 matches', check: s => s.wins >= 25 },
  { id: 'streak_3', name: 'On a Roll', desc: 'Win 3 rounds in a row', check: s => s.bestWinStreak >= 3 },
  { id: 'streak_5', name: 'Unstoppable', desc: 'Win 5 rounds in a row', check: s => s.bestWinStreak >= 5 },
  { id: 'veteran', name: 'Veteran', desc: 'Play 50 matches', check: s => s.gamesPlayed >= 50 },
  { id: 'chatterbox', name: 'Chatterbox', desc: 'Send 20 chat messages', check: s => s.chatMessages >= 20 },
  { id: 'daily_3', name: 'Regular', desc: 'Reach a 3-day streak', check: s => s.dailyStreak >= 3 },
  { id: 'daily_7', name: 'Dedicated', desc: 'Reach a 7-day streak', check: s => s.dailyStreak >= 7 }
];

// ----------------------------------------------------------------------------
// Persistent stats store (flat JSON file — see README for DB upgrade path)
// ----------------------------------------------------------------------------
let statsStore = {};
let saveScheduled = false;

function loadStats() {
  try {
    fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true });
    if (fs.existsSync(STATS_FILE)) {
      statsStore = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('[stats] failed to load, starting fresh:', err.message);
    statsStore = {};
  }
}

// Debounced save: many rounds can finish in quick succession, so we coalesce
// disk writes instead of doing one per event.
function scheduleSave() {
  if (saveScheduled) return;
  saveScheduled = true;
  setTimeout(() => {
    saveScheduled = false;
    fs.writeFile(STATS_FILE, JSON.stringify(statsStore, null, 2), err => {
      if (err) console.error('[stats] save failed:', err.message);
    });
  }, 2000);
}

function statsKeyFor(nickname) {
  return nickname.trim().toLowerCase();
}

function defaultStats() {
  return {
    displayName: null,
    wins: 0, losses: 0, draws: 0, gamesPlayed: 0,
    winStreak: 0, bestWinStreak: 0,
    chatMessages: 0,
    dailyStreak: 0, lastPlayedDate: null,
    achievements: []
  };
}

// Looks up (creating if needed) a player's persisted stats. Also refreshes
// `displayName` so the leaderboard shows the nickname's latest casing even
// though records are keyed by a lowercased, collision-safe string.
function getStats(nickname) {
  const key = statsKeyFor(nickname);
  if (!statsStore[key]) statsStore[key] = defaultStats();
  statsStore[key].displayName = nickname;
  return statsStore[key];
}

// Applies today's login/play to the daily-streak counter. Called once per
// player each time they establish a session (join or reconnect).
function touchDailyStreak(nickname) {
  const stats = getStats(nickname);
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
  if (stats.lastPlayedDate === today) {
    // already counted today
  } else {
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    stats.dailyStreak = stats.lastPlayedDate === yesterday ? stats.dailyStreak + 1 : 1;
    stats.lastPlayedDate = today;
  }
  scheduleSave();
  return stats;
}

// Records the authoritative outcome of one round into a player's lifetime
// stats and returns any achievement ids newly unlocked by this update.
function recordRoundResult(nickname, outcome /* 'win' | 'loss' | 'draw' */) {
  const stats = getStats(nickname);
  stats.gamesPlayed += 1;
  if (outcome === 'win') {
    stats.wins += 1;
    stats.winStreak += 1;
    stats.bestWinStreak = Math.max(stats.bestWinStreak, stats.winStreak);
  } else if (outcome === 'loss') {
    stats.losses += 1;
    stats.winStreak = 0;
  } else {
    stats.draws += 1;
    stats.winStreak = 0;
  }

  const unlockedBefore = new Set(stats.achievements);
  const newlyUnlocked = [];
  for (const ach of ACHIEVEMENTS) {
    if (!unlockedBefore.has(ach.id) && ach.check(stats)) {
      stats.achievements.push(ach.id);
      newlyUnlocked.push(ach.id);
    }
  }
  scheduleSave();
  return { stats, newlyUnlocked };
}

function recordChatMessage(nickname) {
  const stats = getStats(nickname);
  stats.chatMessages += 1;
  const unlockedBefore = new Set(stats.achievements);
  const newlyUnlocked = [];
  for (const ach of ACHIEVEMENTS) {
    if (!unlockedBefore.has(ach.id) && ach.check(stats)) {
      stats.achievements.push(ach.id);
      newlyUnlocked.push(ach.id);
    }
  }
  scheduleSave();
  return { stats, newlyUnlocked };
}

function getLeaderboard(limit = 10) {
  return Object.entries(statsStore)
    .map(([key, s]) => ({ nickname: s.displayName || key, ...s }))
    .filter(s => s.gamesPlayed > 0)
    .sort((a, b) => (b.wins - b.losses) - (a.wins - a.losses) || b.wins - a.wins)
    .slice(0, limit)
    .map(({ nickname, wins, losses, draws, gamesPlayed, bestWinStreak }) =>
      ({ nickname, wins, losses, draws, gamesPlayed, bestWinStreak }));
}

// ----------------------------------------------------------------------------
// Sanitization / validation helpers (anti-cheat & anti-XSS surface)
// ----------------------------------------------------------------------------
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function sanitizeNickname(raw) {
  const cleaned = escapeHtml(String(raw || '').trim()).slice(0, MAX_NICKNAME_LEN);
  return cleaned.length ? cleaned : `Player${Math.floor(1000 + Math.random() * 9000)}`;
}

function sanitizeAvatar(raw) {
  // Avatars are simple emoji identifiers chosen from a fixed client-side
  // palette; we just guard length so nothing but a short token gets stored.
  const cleaned = String(raw || '🎮').slice(0, 8);
  return cleaned;
}

function isValidMove(move) {
  return typeof move === 'string' && MOVES.has(move);
}

// ----------------------------------------------------------------------------
// Room codes — guaranteed unique among currently-active rooms
// ----------------------------------------------------------------------------
const rooms = new Map(); // code -> Room

function generateRoomCode() {
  let code;
  do {
    code = Array.from({ length: ROOM_CODE_LENGTH },
      () => ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)]).join('');
  } while (rooms.has(code)); // re-roll on the (rare) collision -> no duplicate room IDs
  return code;
}

// ----------------------------------------------------------------------------
// Sessions — a persistent identity across reconnects / page reloads.
// The client stores `token` in localStorage and presents it on every
// connection so we can restore nickname, stats and an in-progress room.
// ----------------------------------------------------------------------------
const sessions = new Map(); // token -> Session

function createSession(nickname, avatar) {
  const token = crypto.randomUUID();
  const session = {
    token, nickname, avatar,
    socketId: null,
    roomCode: null,
    disconnectTimer: null
  };
  sessions.set(token, session);
  return session;
}

// ----------------------------------------------------------------------------
// Rooms / matches
// ----------------------------------------------------------------------------
function createRoom(code, isPrivate) {
  const room = {
    code,
    isPrivate,
    players: [],           // [{ token, socketId, nickname, avatar, connected, score }]
    phase: 'waiting',       // waiting -> countdown -> choosing -> reveal
    round: 0,
    moves: {},              // token -> move (hidden until both present)
    moveDeadline: null,     // ms epoch; set when phase becomes 'choosing'
    rematchVotes: new Set(),
    countdownTimer: null,
    moveTimer: null
  };
  rooms.set(code, room);
  return room;
}

// `forToken` lets us tell the requesting client which array entry is
// *them*, since nicknames are not unique (two players can pick the same
// one) and are therefore not a safe way for the client to self-identify.
function roomPublicState(room, forToken) {
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    players: room.players.map(p => ({
      nickname: p.nickname, avatar: p.avatar, connected: p.connected, score: p.score,
      isYou: p.token === forToken
    }))
  };
}

function opponentOf(room, token) {
  return room.players.find(p => p.token !== token);
}
function playerOf(room, token) {
  return room.players.find(p => p.token === token);
}

function destroyRoom(room) {
  clearTimeout(room.countdownTimer);
  clearTimeout(room.moveTimer);
  rooms.delete(room.code);
}

function emitToRoom(room, event, payload) {
  for (const p of room.players) {
    if (p.connected) io.to(p.socketId).emit(event, payload);
  }
}

// Like emitToRoom, but the payload is produced per-recipient via
// `buildPayload(player)` — used for anything that embeds roomPublicState,
// since each player needs their own `isYou` flag set correctly.
function emitToRoomPerPlayer(room, event, buildPayload) {
  for (const p of room.players) {
    if (p.connected) io.to(p.socketId).emit(event, buildPayload(p));
  }
}

// Starts the 3-2-1-Go countdown, then opens the choosing phase for a round.
function beginCountdown(room) {
  room.phase = 'countdown';
  room.moves = {};
  room.rematchVotes.clear();
  let n = ROUND_COUNTDOWN_S;
  emitToRoom(room, 'game:countdown', { value: n });
  clearTimeout(room.countdownTimer);
  const tick = () => {
    n -= 1;
    if (n > 0) {
      emitToRoom(room, 'game:countdown', { value: n });
      room.countdownTimer = setTimeout(tick, 1000);
    } else {
      emitToRoom(room, 'game:countdown', { value: 0 }); // "Go!"
      room.round += 1;
      room.phase = 'choosing';
      const deadline = Date.now() + MOVE_TIME_LIMIT_MS;
      room.moveDeadline = deadline;
      emitToRoom(room, 'game:start', { round: room.round, deadline });
      clearTimeout(room.moveTimer);
      room.moveTimer = setTimeout(() => resolveRound(room), MOVE_TIME_LIMIT_MS + 250);
    }
  };
  room.countdownTimer = setTimeout(tick, 1000);
}

// Authoritative outcome calculation. Never derived from anything the client
// claims — only from moves this server itself received and stored.
function decide(moveA, moveB) {
  if (moveA === moveB) return 'draw';
  return BEATS[moveA] === moveB ? 'a' : 'b';
}

function resolveRound(room) {
  if (room.phase !== 'choosing') return; // already resolved (both moved in time)
  clearTimeout(room.moveTimer);
  room.phase = 'reveal';

  const [p1, p2] = room.players;
  const m1 = room.moves[p1.token] || null; // null = timed out, no move
  const m2 = room.moves[p2.token] || null;

  let outcome; // 'p1' | 'p2' | 'draw'
  if (m1 && m2) outcome = decide(m1, m2) === 'draw' ? 'draw' : (decide(m1, m2) === 'a' ? 'p1' : 'p2');
  else if (m1 && !m2) outcome = 'p1';   // opponent forfeited by timeout
  else if (!m1 && m2) outcome = 'p2';
  else outcome = 'draw';                 // both forfeited

  if (outcome === 'p1') p1.score += 1;
  if (outcome === 'p2') p2.score += 1;

  const results = {};
  for (const [me, other, myOutcome] of [
    [p1, p2, outcome === 'draw' ? 'draw' : (outcome === 'p1' ? 'win' : 'loss')],
    [p2, p1, outcome === 'draw' ? 'draw' : (outcome === 'p2' ? 'win' : 'loss')]
  ]) {
    const { stats, newlyUnlocked } = recordRoundResult(me.nickname, myOutcome);
    results[me.token] = { stats, newlyUnlocked };
  }

  for (const [me, other] of [[p1, p2], [p2, p1]]) {
    if (!me.connected) continue;
    io.to(me.socketId).emit('game:round_result', {
      round: room.round,
      yourMove: room.moves[me.token] || null,
      opponentMove: room.moves[other.token] || null,
      result: outcome === 'draw' ? 'draw' : (outcome === (me === p1 ? 'p1' : 'p2') ? 'win' : 'loss'),
      scores: { you: me.score, opponent: other.score },
      stats: results[me.token].stats,
      newAchievements: results[me.token].newlyUnlocked
    });
  }
}

// Rebuilds the same shape of payload resolveRound() sends over
// 'game:round_result', for a player who reconnects while phase is still
// 'reveal' (i.e. they dropped right as the round ended, before a rematch
// started the next countdown). room.moves / room.players scores are left
// untouched by resolveRound and only get cleared by the next
// beginCountdown(), so they're still valid to recompute from here.
// Without this, a player reconnecting mid-reveal lands on the game screen
// with no result overlay at all — no score, no Rematch button — and is
// stuck until the opponent does something, since the overlay (and its
// Rematch button) never opens with an empty roomPublicState() snapshot.
function reconstructRoundResult(room, token) {
  const me = playerOf(room, token);
  const opp = opponentOf(room, token);
  if (!me || !opp) return null;

  const myMove = room.moves[me.token] || null;
  const oppMove = room.moves[opp.token] || null;

  let result;
  if (myMove && oppMove) {
    const d = decide(myMove, oppMove);
    result = d === 'draw' ? 'draw' : (d === 'a' ? 'win' : 'loss');
  } else if (myMove && !oppMove) {
    result = 'win';
  } else if (!myMove && oppMove) {
    result = 'loss';
  } else {
    result = 'draw';
  }

  return {
    round: room.round,
    yourMove: myMove,
    opponentMove: oppMove,
    result,
    scores: { you: me.score, opponent: opp.score },
    stats: getStats(me.nickname),
    newAchievements: []
  };
}

// A round only advances once BOTH players have voted to rematch, so nobody
// gets dragged into a round they didn't agree to.
function maybeStartRematch(room) {
  if (room.rematchVotes.size === room.players.length && room.players.length === 2) {
    beginCountdown(room);
  }
}

// ----------------------------------------------------------------------------
// Matchmaking queue (Quick Match)
// ----------------------------------------------------------------------------
const queue = []; // array of tokens waiting

function tryPairQueue() {
  while (queue.length >= 2) {
    const tokenA = queue.shift();
    const tokenB = queue.shift();
    const sessA = sessions.get(tokenA);
    const sessB = sessions.get(tokenB);
    // Guard against a token that disconnected while queued. Either side
    // being stale must only discard *that* token — the other one (if
    // still valid) goes back on the front of the queue so it isn't lost
    // and keeps waiting for its next pairing attempt.
    const aValid = sessA && sessA.socketId;
    const bValid = sessB && sessB.socketId;
    if (!aValid && !bValid) { continue; }
    if (!aValid) { queue.unshift(tokenB); continue; }
    if (!bValid) { queue.unshift(tokenA); continue; }

    const code = generateRoomCode();
    const room = createRoom(code, false);
    joinRoom(room, sessA);
    joinRoom(room, sessB);
    emitToRoomPerPlayer(room, 'match:found', p => roomPublicState(room, p.token));
    beginCountdown(room);
  }
}

function joinRoom(room, session) {
  room.players.push({
    token: session.token,
    socketId: session.socketId,
    nickname: session.nickname,
    avatar: session.avatar,
    connected: true,
    score: 0
  });
  session.roomCode = room.code;
  io.sockets.sockets.get(session.socketId)?.join(room.code);
}

function leaveRoom(session, notifyReason) {
  const room = rooms.get(session.roomCode);
  session.roomCode = null;
  if (!room) return;
  const opp = opponentOf(room, session.token);
  room.players = room.players.filter(p => p.token !== session.token);
  if (opp && opp.connected) {
    io.to(opp.socketId).emit('opponent:left', { reason: notifyReason || 'left' });
  }
  // The whole match ends the moment either player leaves, so the opponent's
  // session must forget this room too — otherwise their session still
  // points at a code we're about to delete, and any late game:move /
  // game:rematch from their (not-yet-updated) client would silently no-op
  // against a room that no longer exists instead of being cleanly rejected.
  if (opp) {
    const oppSession = sessions.get(opp.token);
    if (oppSession) oppSession.roomCode = null;
  }
  destroyRoom(room);
}

// ----------------------------------------------------------------------------
// Socket.io wiring
// ----------------------------------------------------------------------------
io.on('connection', socket => {
  let session = null; // resolved once the client sends 'player:join'

  // --- Identity -------------------------------------------------------
  socket.on('player:join', (payload = {}) => {
    const nickname = sanitizeNickname(payload.nickname);
    const avatar = sanitizeAvatar(payload.avatar);
    const existing = payload.token && sessions.get(payload.token);

    if (existing) {
      // Restoring a known player (page reload / reconnect / new tab).
      session = existing;
      session.nickname = nickname;
      session.avatar = avatar;
      session.socketId = socket.id;
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;

      // If they were mid-match, rejoin them to that room's socket.io room
      // and let the opponent know the connection is back.
      const room = session.roomCode && rooms.get(session.roomCode);
      if (room) {
        const slot = playerOf(room, session.token);
        if (slot) {
          slot.socketId = socket.id;
          slot.connected = true;
          socket.join(room.code);
          const opp = opponentOf(room, session.token);
          if (opp && opp.connected) io.to(opp.socketId).emit('opponent:reconnected');
          // Include enough of the live round state that the client can
          // correctly restore the "choosing" screen (timer + move buttons)
          // instead of leaving a reconnecting player stuck with disabled
          // buttons until their move times out.
          socket.emit('room:resume', {
            ...roomPublicState(room, session.token),
            moveDeadline: room.phase === 'choosing' ? room.moveDeadline || null : null,
            youMoved: Boolean(room.moves[session.token]),
            opponentMoved: opp ? Boolean(room.moves[opp.token]) : false,
            roundResult: room.phase === 'reveal' ? reconstructRoundResult(room, session.token) : null
          });
        }
      }
    } else {
      session = createSession(nickname, avatar);
      session.socketId = socket.id;
    }

    const stats = touchDailyStreak(session.nickname);
    socket.emit('player:welcome', {
      token: session.token,
      nickname: session.nickname,
      avatar: session.avatar,
      stats,
      achievements: ACHIEVEMENTS.map(({ id, name, desc }) => ({ id, name, desc }))
    });
  });

  function requireSession() {
    if (!session) { socket.emit('error:message', { message: 'Not identified yet.' }); return false; }
    return true;
  }

  // --- Room creation / joining ----------------------------------------
  socket.on('room:create', () => {
    if (!requireSession()) return;
    if (session.roomCode) return; // already in a room
    const code = generateRoomCode();
    const room = createRoom(code, true);
    joinRoom(room, session);
    socket.emit('room:created', roomPublicState(room, session.token));
  });

  socket.on('room:join', ({ code } = {}) => {
    if (!requireSession()) return;
    const room = rooms.get(String(code || '').toUpperCase().trim());
    if (!room) return socket.emit('error:message', { message: 'Room not found.' });
    if (room.players.length >= 2) return socket.emit('error:message', { message: 'Room is full.' });
    if (session.roomCode) return socket.emit('error:message', { message: 'Already in a room.' });

    joinRoom(room, session);
    emitToRoomPerPlayer(room, 'room:joined', p => roomPublicState(room, p.token));
    if (room.players.length === 2) beginCountdown(room);
  });

  socket.on('match:quick', () => {
    if (!requireSession()) return;
    if (session.roomCode) return;
    if (!queue.includes(session.token)) queue.push(session.token);
    socket.emit('match:waiting');
    tryPairQueue();
  });

  socket.on('match:cancel', () => {
    const i = queue.indexOf(session?.token);
    if (i !== -1) queue.splice(i, 1);
  });

  socket.on('room:leave', () => {
    if (!session || !session.roomCode) return;
    const i = queue.indexOf(session.token);
    if (i !== -1) queue.splice(i, 1);
    leaveRoom(session, 'left');
  });

  // --- Gameplay ---------------------------------------------------------
  socket.on('game:move', ({ move } = {}) => {
    if (!requireSession() || !session.roomCode) return;
    const room = rooms.get(session.roomCode);
    if (!room || room.phase !== 'choosing') return;              // wrong phase -> ignore
    if (!isValidMove(move)) return;                                // not rock/paper/scissors -> ignore
    if (room.moves[session.token]) return;                         // already moved -> ignore (no take-backs)

    room.moves[session.token] = move;                              // stored server-side, never echoed back yet
    const opp = opponentOf(room, session.token);
    if (opp && opp.connected) io.to(opp.socketId).emit('game:opponent_chose');
    socket.emit('game:move_ack');

    if (Object.keys(room.moves).length === room.players.length) {
      resolveRound(room);
    }
  });

  socket.on('game:rematch', () => {
    if (!session || !session.roomCode) return;
    const room = rooms.get(session.roomCode);
    if (!room) return;
    room.rematchVotes.add(session.token);
    const opp = opponentOf(room, session.token);
    if (opp && opp.connected) io.to(opp.socketId).emit('game:rematch_requested');
    maybeStartRematch(room);
  });

  // --- Chat ---------------------------------------------------------------
  let lastChatAt = 0;
  socket.on('chat:send', ({ text } = {}) => {
    if (!session || !session.roomCode) return;
    const now = Date.now();
    if (now - lastChatAt < CHAT_MIN_INTERVAL_MS) return; // basic flood guard
    lastChatAt = now;

    const clean = escapeHtml(String(text || '').trim()).slice(0, MAX_CHAT_LEN);
    if (!clean) return;
    const room = rooms.get(session.roomCode);
    if (!room) return;

    const { newlyUnlocked } = recordChatMessage(session.nickname);
    emitToRoom(room, 'chat:message', { from: session.nickname, text: clean, ts: now });
    if (newlyUnlocked.length) socket.emit('achievements:unlocked', { ids: newlyUnlocked });
  });

  // --- Leaderboard ----------------------------------------------------
  socket.on('leaderboard:get', () => {
    socket.emit('leaderboard:data', getLeaderboard());
  });

  // --- Disconnect / reconnection grace --------------------------------
  socket.on('disconnect', () => {
    if (!session) return;
    const qi = queue.indexOf(session.token);
    if (qi !== -1) queue.splice(qi, 1);

    const room = session.roomCode && rooms.get(session.roomCode);
    if (!room) return;
    const slot = playerOf(room, session.token);
    if (slot) slot.connected = false;
    const opp = opponentOf(room, session.token);
    if (opp && opp.connected) io.to(opp.socketId).emit('opponent:reconnecting');

    session.disconnectTimer = setTimeout(() => {
      // Grace period expired without the player coming back — end the match.
      if (rooms.get(room.code)) {
        if (opp && opp.connected) io.to(opp.socketId).emit('opponent:left', { reason: 'disconnected' });
        // BUGFIX: the opponent's session must forget this room too — same
        // reasoning as the comment on leaveRoom() above. Without this, a
        // still-connected opponent's session.roomCode keeps pointing at a
        // room we're about to delete, so every future room:create /
        // match:quick / game:move from them silently no-ops (the "already
        // in a room" guards see a non-null roomCode) instead of working or
        // being cleanly rejected — effectively soft-locking that player.
        if (opp) {
          const oppSession = sessions.get(opp.token);
          if (oppSession) oppSession.roomCode = null;
        }
        destroyRoom(room);
      }
      session.roomCode = null;
    }, RECONNECT_GRACE_MS);
  });
});

// ----------------------------------------------------------------------------
// Startup
// ----------------------------------------------------------------------------
loadStats();
server.listen(PORT, () => {
  console.log(`RPS Arena server listening on http://localhost:${PORT}`);
});
