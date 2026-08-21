/**
 * ============================================================================
 *  RPS ARENA — CLIENT
 * ============================================================================
 * This file only ever *displays* what the server tells it. It never decides
 * who won a round or trusts anything about the opponent's move until the
 * server broadcasts the official `game:round_result` — see server.js for why.
 *
 * Layout of this file:
 *   1. Persistent identity (localStorage) + tiny state store
 *   2. Sound engine (Web Audio API — no binary asset files needed)
 *   3. Screen/router helpers
 *   4. Socket.io connection + all server event handlers
 *   5. DOM wiring or each screen (start, menu, waiting, countdown, game,
 *      leaderboard, achievements)
 * ============================================================================
 */

(() => {
  'use strict';

  // --------------------------------------------------------------------
  // 1. Persistent identity & lightweight state
  // --------------------------------------------------------------------
  const AVATARS = ['🎮','🐱','🐶','🦊','🐼','🦁','🐸','🐵','🤖','👾','🧙','🥷','🦄','🐺','🐯','🦖','🐙','⚡'];

  const store = {
    get token() { return localStorage.getItem('rps.token') || ''; },
    set token(v) { localStorage.setItem('rps.token', v); },
    get nickname() { return localStorage.getItem('rps.nickname') || ''; },
    set nickname(v) { localStorage.setItem('rps.nickname', v); },
    get avatar() { return localStorage.getItem('rps.avatar') || AVATARS[0]; },
    set avatar(v) { localStorage.setItem('rps.avatar', v); },
    get musicOn() { return localStorage.getItem('rps.music') !== 'off'; },
    set musicOn(v) { localStorage.setItem('rps.music', v ? 'on' : 'off'); }
  };

  // Captured once, before anything below can overwrite store.token — tells
  // us whether this load is a *returning* player (one who already has a
  // persisted session) as opposed to someone seeing the app for the first
  // time and who still needs to pick a nickname/avatar.
  const hadTokenOnLoad = Boolean(store.token);

  const state = {
    stats: null,
    achievementsMeta: [],
    room: null,          // last known public room state from the server
    myMove: null,
    moveDeadline: 0,
    rafId: null,
    chatOpen: false,
    unreadChat: 0,
    quickMatchActive: false,
    hostingRoom: false
  };

  // --------------------------------------------------------------------
  // 2. Sound engine — synthesized so the game needs zero audio assets.
  //    (Swap in real files later by pointing these helpers at <audio> tags —
  //    see README "Adding real audio" section.)
  // --------------------------------------------------------------------
  const Sound = (() => {
    let ctx = null;
    let musicNodes = null;

    function ensureCtx() {
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === 'suspended') ctx.resume();
      return ctx;
    }

    function tone(freq, duration, type = 'sine', gainPeak = 0.18, delay = 0) {
      if (!store.musicOn && type === '__music__') return; // guard, unused path
      try {
        const c = ensureCtx();
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = type;
        osc.frequency.value = freq;
        const t0 = c.currentTime + delay;
        gain.gain.setValueAtTime(0, t0);
        gain.gain.linearRampToValueAtTime(gainPeak, t0 + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
        osc.connect(gain).connect(c.destination);
        osc.start(t0);
        osc.stop(t0 + duration + 0.05);
      } catch (e) { /* audio not available yet — ignore */ }
    }

    return {
      click: () => tone(320, 0.08, 'square', 0.08),
      select: () => tone(520, 0.12, 'triangle', 0.15),
      countdownBeep: () => tone(440, 0.15, 'sine', 0.2),
      go: () => { tone(660, 0.22, 'sawtooth', 0.22); tone(880, 0.22, 'sine', 0.15, 0.05); },
      win: () => { [523, 659, 784, 1046].forEach((f, i) => tone(f, 0.28, 'triangle', 0.2, i * 0.09)); },
      lose: () => { [392, 330, 261].forEach((f, i) => tone(f, 0.3, 'sawtooth', 0.16, i * 0.1)); },
      draw: () => { tone(440, 0.2, 'sine', 0.15); tone(440, 0.2, 'sine', 0.15, 0.15); },
      chatPop: () => tone(700, 0.06, 'square', 0.08),
      achievement: () => { [660, 880, 1108].forEach((f, i) => tone(f, 0.25, 'triangle', 0.2, i * 0.08)); },

      startMusic() {
        if (!store.musicOn || musicNodes) return;
        const c = ensureCtx();
        const master = c.createGain();
        master.gain.value = 0.05;
        master.connect(c.destination);
        // A slow ambient arpeggio loop — deliberately sparse so it reads as
        // "arena ambience" rather than a distracting chiptune.
        const notes = [220, 277.18, 329.63, 392, 329.63, 277.18];
        let i = 0;
        const id = setInterval(() => {
          if (!store.musicOn) return;
          const osc = c.createOscillator();
          const g = c.createGain();
          osc.type = 'sine';
          osc.frequency.value = notes[i % notes.length];
          g.gain.setValueAtTime(0, c.currentTime);
          g.gain.linearRampToValueAtTime(0.6, c.currentTime + 0.4);
          g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 1.6);
          osc.connect(g).connect(master);
          osc.start();
          osc.stop(c.currentTime + 1.7);
          i++;
        }, 1400);
        musicNodes = { master, id };
      },
      stopMusic() {
        if (!musicNodes) return;
        clearInterval(musicNodes.id);
        musicNodes.master.disconnect();
        musicNodes = null;
      },
      toggleMusic() {
        store.musicOn = !store.musicOn;
        if (store.musicOn) this.startMusic(); else this.stopMusic();
        return store.musicOn;
      },
      unlock() { ensureCtx(); if (store.musicOn) this.startMusic(); }
    };
  })();

  // --------------------------------------------------------------------
  // 3. Screen / router helpers
  // --------------------------------------------------------------------
  function showScreen(id) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById(id).classList.add('active');
  }

  function toast(message, kind = 'info') {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    if (kind === 'error') el.style.borderColor = 'var(--danger)';
    document.getElementById('toastStack').appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  function confettiBurst() {
    const colors = ['#00e5ff', '#ff2e6d', '#ffc93c', '#2ed573'];
    for (let i = 0; i < 40; i++) {
      const piece = document.createElement('div');
      piece.className = 'confetti-piece';
      piece.style.left = Math.random() * 100 + 'vw';
      piece.style.background = colors[i % colors.length];
      piece.style.animationDuration = (1.6 + Math.random() * 1.2) + 's';
      piece.style.transform = `rotate(${Math.random() * 360}deg)`;
      document.body.appendChild(piece);
      setTimeout(() => piece.remove(), 3000);
    }
  }

  // --------------------------------------------------------------------
  // 3b. Cartoon intro splash — plays once on load, dismisses itself.
  //     Purely cosmetic and runs independently of the socket/session
  //     lifecycle below, so it never blocks or delays app boot.
  // --------------------------------------------------------------------
  (function initCartoonSplash() {
    const splash = document.getElementById('cartoonSplash');
    const creditEl = document.getElementById('cartoonSplashCredit');
    if (!splash || !creditEl) return;

    const CREDIT_TEXT = 'Created by Sayan';
    const LETTER_COLORS = ['var(--cyan)', 'var(--gold)', 'var(--magenta)'];
    const START_DELAY_S = 0.5; // let the ✊✋✌️ pop-in lead before letters start
    const PER_LETTER_S = 0.045;
    let colorIdx = 0;
    [...CREDIT_TEXT].forEach((ch, i) => {
      const span = document.createElement('span');
      span.textContent = ch === ' ' ? '\u00A0' : ch;
      span.style.animationDelay = `${START_DELAY_S + i * PER_LETTER_S}s`;
      if (ch !== ' ') {
        span.style.color = LETTER_COLORS[colorIdx % LETTER_COLORS.length];
        colorIdx++;
      }
      creditEl.appendChild(span);
    });

    let dismissed = false;
    function dismiss() {
      if (dismissed) return;
      dismissed = true;
      splash.classList.add('hidden');
      setTimeout(() => splash.remove(), 500);
    }

    splash.addEventListener('click', dismiss);
    splash.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') dismiss(); });
    setTimeout(dismiss, 2600); // auto-dismiss once the animation has played out
  })();

  // --------------------------------------------------------------------
  // 4. Socket.io connection
  // --------------------------------------------------------------------
  const socket = io({ reconnection: true, reconnectionDelay: 800, reconnectionDelayMax: 4000 });

  const connDot = document.getElementById('connDot');
  const connLabel = document.getElementById('connLabel');

  function setConn(status) {
    connDot.className = 'conn-dot ' + status;
    connLabel.textContent = status === 'online' ? 'Online' : status === 'reconnecting' ? 'Reconnecting…' : 'Offline';
  }

  socket.on('connect', () => {
    setConn('online');
    // (Re)identify ourselves. If we have a token, the server restores our
    // session (stats, and — if we were mid-match — our room) automatically.
    socket.emit('player:join', { nickname: store.nickname, avatar: store.avatar, token: store.token || undefined });
  });
  socket.on('disconnect', () => setConn('reconnecting'));
  socket.io.on('reconnect_attempt', () => setConn('reconnecting'));

  socket.on('error:message', ({ message }) => toast(message, 'error'));

  // --- identity -----------------------------------------------------------
  socket.on('player:welcome', payload => {
    store.token = payload.token;
    store.nickname = payload.nickname;
    store.avatar = payload.avatar;
    state.stats = payload.stats;
    state.achievementsMeta = payload.achievements;
    renderMenuProfile();

    // BUGFIX: a returning player (page reload, not mid-match) was left
    // stuck on the nickname/avatar entry screen and had to resubmit it
    // every time, even though the server had already restored their
    // session — defeating the point of persisting the token. Only skip
    // the entry screen for a *returning* session, and only if room:resume
    // hasn't already routed us into an in-progress match (it fires before
    // this event and sets state.room).
    if (hadTokenOnLoad && !state.room && document.getElementById('screen-start').classList.contains('active')) {
      showScreen('screen-menu');
    }
  });

  socket.on('achievements:unlocked', ({ ids }) => announceAchievements(ids));

  function announceAchievements(ids) {
    ids.forEach(id => {
      const meta = state.achievementsMeta.find(a => a.id === id);
      if (meta) { toast(`🎖 Achievement unlocked: ${meta.name}`); Sound.achievement(); }
    });
  }

  // --- room lifecycle -------------------------------------------------------
  socket.on('room:created', room => {
    state.room = room; state.hostingRoom = true;
    document.getElementById('waitingTitle').textContent = 'Room created!';
    document.getElementById('waitingSub').textContent = 'Share the code below with a friend.';
    document.getElementById('roomCodeDisplay').classList.remove('hidden');
    document.getElementById('roomCodeValue').textContent = room.code;
    showScreen('screen-waiting');
  });

  socket.on('room:joined', room => { state.room = room; });
  socket.on('match:waiting', () => {
    state.quickMatchActive = true;
    document.getElementById('waitingTitle').textContent = 'Searching for opponent…';
    document.getElementById('waitingSub').textContent = 'Hang tight, this usually takes a few seconds.';
    document.getElementById('roomCodeDisplay').classList.add('hidden');
    showScreen('screen-waiting');
  });

  socket.on('match:found', room => { state.room = room; state.quickMatchActive = false; });

  socket.on('room:resume', room => {
    state.room = room;
    toast('Reconnected to your match.');
    setupGameHud(room);
    resetArenaDiscs();
    showScreen('screen-game');

    if (room.phase === 'choosing' && room.moveDeadline) {
      // Restore the in-progress round exactly as this player left it: if
      // they'd already locked in a move, keep the buttons disabled and
      // show their choice; otherwise re-enable the buttons so a
      // reconnecting player isn't stuck unable to act until timeout.
      state.moveDeadline = room.moveDeadline;
      if (room.youMoved) {
        setMoveButtonsEnabled(false);
      } else {
        state.myMove = null;
        setMoveButtonsEnabled(true);
      }
      if (room.opponentMoved) {
        document.getElementById('oppChoiceCaption').textContent = 'Opponent chose ✓';
        document.getElementById('oppChoiceDisc').classList.add('chosen');
      }
      startTimerLoop();
    } else if (room.phase === 'reveal' && room.roundResult) {
      // The round already finished while we were offline — rebuild the
      // exact result overlay (score, moves, Rematch button) instead of
      // leaving the player on a bare arena with no way to act.
      applyRoundResult(room.roundResult);
    } else {
      // Countdown / waiting phases will re-sync themselves via their own
      // upcoming events (game:countdown, game:round_result, etc).
      setMoveButtonsEnabled(false);
    }
  });

  socket.on('opponent:left', ({ reason }) => {
    toast(reason === 'disconnected' ? 'Opponent lost connection and left the match.' : 'Opponent left the match.', 'error');
    resetGameScreen();
    showScreen('screen-menu');
  });

  socket.on('opponent:reconnecting', () => {
    const dot = document.getElementById('oppStatusDot');
    if (dot) dot.classList.add('offline');
    toast('Opponent is reconnecting…');
  });
  socket.on('opponent:reconnected', () => {
    const dot = document.getElementById('oppStatusDot');
    if (dot) dot.classList.remove('offline');
    toast('Opponent reconnected.');
  });

  // --- countdown / round flow ------------------------------------------------
  socket.on('game:countdown', ({ value }) => {
    if (document.getElementById('screen-countdown').classList.contains('active') === false) {
      setupVersusScreen();
      showScreen('screen-countdown');
    }
    document.getElementById('resultOverlay').classList.add('hidden');
    const numEl = document.getElementById('countdownNumber');
    numEl.textContent = value > 0 ? String(value) : 'GO!';
    numEl.style.animation = 'none';
    void numEl.offsetWidth; // restart animation
    numEl.style.animation = '';
    if (value > 0) Sound.countdownBeep(); else Sound.go();
  });

  socket.on('game:start', ({ round, deadline }) => {
    state.myMove = null;
    state.moveDeadline = deadline;
    setupGameHud(state.room, round);
    resetArenaDiscs();
    setMoveButtonsEnabled(true);
    showScreen('screen-game');
    startTimerLoop();
  });

  socket.on('game:opponent_chose', () => {
    const caption = document.getElementById('oppChoiceCaption');
    if (caption) caption.textContent = 'Opponent chose ✓';
    const disc = document.getElementById('oppChoiceDisc');
    if (disc) disc.classList.add('chosen');
  });

  socket.on('game:move_ack', () => { /* server confirmed our move was recorded */ });

  socket.on('game:round_result', payload => applyRoundResult(payload));

  // Shared by the live 'game:round_result' event and by 'room:resume' when
  // a player reconnects while the room is still in the 'reveal' phase (see
  // server.js reconstructRoundResult) — both need to land the player on
  // the exact same result overlay, not just the live-event path.
  function applyRoundResult(payload) {
    if (!payload) return;
    stopTimerLoop();
    setMoveButtonsEnabled(false);
    state.stats = payload.stats;

    // Keep state.room's scores in sync with the authoritative result —
    // otherwise the next round's game:start -> setupGameHud() would read
    // the stale scores from the last full room snapshot (match start, or
    // last reconnect) and flash the HUD back to an old score.
    if (state.room) {
      const me = state.room.players.find(p => p.isYou);
      const opp = state.room.players.find(p => !p.isYou);
      if (me) me.score = payload.scores.you;
      if (opp) opp.score = payload.scores.opponent;
    }

    document.getElementById('hudYouScore').textContent = payload.scores.you;
    document.getElementById('hudOppScore').textContent = payload.scores.opponent;

    const ICONS = { rock: '✊', paper: '✋', scissors: '✌️' };
    document.getElementById('yourChoiceDisc').textContent = payload.yourMove ? ICONS[payload.yourMove] : '❌';
    document.getElementById('oppChoiceDisc').textContent = payload.opponentMove ? ICONS[payload.opponentMove] : '❌';
    document.getElementById('oppChoiceDisc').classList.remove('chosen');

    showResultOverlay(payload);
    if (payload.newAchievements?.length) announceAchievements(payload.newAchievements);
  }

  function showResultOverlay(payload) {
    const overlay = document.getElementById('resultOverlay');
    const title = document.getElementById('resultTitle');
    const ICONS = { rock: '✊', paper: '✋', scissors: '✌️' };

    title.textContent = payload.result === 'win' ? 'VICTORY' : payload.result === 'loss' ? 'DEFEAT' : 'DRAW';
    title.className = 'result-card__title ' + payload.result;

    document.getElementById('revealYouIcon').textContent = payload.yourMove ? ICONS[payload.yourMove] : '⏱';
    document.getElementById('revealOppIcon').textContent = payload.opponentMove ? ICONS[payload.opponentMove] : '⏱';
    document.getElementById('resultScore').textContent = `${payload.scores.you} – ${payload.scores.opponent}`;
    document.getElementById('resultWaitingRematch').classList.add('hidden');
    document.getElementById('btnRematch').disabled = false;
    document.getElementById('btnRematch').textContent = '🔁 Rematch';

    overlay.classList.remove('hidden');
    if (payload.result === 'win') { Sound.win(); confettiBurst(); }
    else if (payload.result === 'loss') Sound.lose();
    else Sound.draw();
  }

  socket.on('game:rematch_requested', () => toast('Opponent wants a rematch!'));

  // --- chat ------------------------------------------------------------------
  socket.on('chat:message', ({ from, text, ts }) => {
    const mine = from === store.nickname;
    const wrap = document.getElementById('chatMessages');
    const row = document.createElement('div');
    row.className = 'chat-msg' + (mine ? ' mine' : '');
    const time = new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    row.innerHTML = `<span class="chat-msg__from">${from}</span>${text} <span style="color:var(--text-lo);font-size:10px;">${time}</span>`;
    wrap.appendChild(row);
    wrap.scrollTop = wrap.scrollHeight;
    if (!mine) {
      Sound.chatPop();
      if (!state.chatOpen) {
        state.unreadChat++;
        const badge = document.getElementById('chatBadge');
        badge.textContent = state.unreadChat;
        badge.classList.remove('hidden');
      }
    }
  });

  // --- leaderboard -------------------------------------------------------
  socket.on('leaderboard:data', list => {
    const wrap = document.getElementById('leaderboardList');
    wrap.innerHTML = '';
    if (!list.length) {
      wrap.innerHTML = '<div class="leaderboard-empty">No matches played yet — be the first!</div>';
      return;
    }
    list.forEach((row, i) => {
      const el = document.createElement('div');
      el.className = 'leaderboard-row';
      el.innerHTML = `
        <span class="leaderboard-row__rank">#${i + 1}</span>
        <span class="leaderboard-row__name">${row.nickname}</span>
        <span class="leaderboard-row__stats">${row.wins}W ${row.losses}L ${row.draws}D</span>`;
      wrap.appendChild(el);
    });
  });

  // --------------------------------------------------------------------
  // 5. DOM wiring
  // --------------------------------------------------------------------

  // ---- Start screen: avatar picker + entry form ----
  const avatarGrid = document.getElementById('avatarGrid');
  AVATARS.forEach(a => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'avatar-opt';
    btn.textContent = a;
    btn.addEventListener('click', () => {
      document.querySelectorAll('.avatar-opt').forEach(x => x.classList.remove('selected'));
      btn.classList.add('selected');
      store.avatar = a;
      Sound.click();
    });
    avatarGrid.appendChild(btn);
  });

  function initEntryScreen() {
    document.getElementById('nicknameInput').value = store.nickname;
    const savedAvatar = store.avatar;
    const match = [...document.querySelectorAll('.avatar-opt')].find(b => b.textContent === savedAvatar);
    (match || avatarGrid.firstChild).classList.add('selected');
    if (!store.avatar) store.avatar = savedAvatar;
  }
  initEntryScreen();

  document.getElementById('entryForm').addEventListener('submit', e => {
    e.preventDefault();
    Sound.unlock(); // first user gesture — safe to start audio context / music
    const nickname = document.getElementById('nicknameInput').value.trim() || 'Player';
    const chosen = document.querySelector('.avatar-opt.selected')?.textContent || AVATARS[0];
    store.nickname = nickname;
    store.avatar = chosen;
    socket.emit('player:join', { nickname, avatar: chosen, token: store.token || undefined });
    showScreen('screen-menu');
  });

  // ---- Menu screen ----
  function renderMenuProfile() {
    document.getElementById('menuAvatar').textContent = store.avatar;
    document.getElementById('menuNickname').textContent = store.nickname;
    if (state.stats) {
      document.getElementById('menuStreak').textContent = `🔥 Daily streak: ${state.stats.dailyStreak}`;
      const pills = document.getElementById('menuStats');
      pills.innerHTML = `
        <span class="pill pill--win">${state.stats.wins} W</span>
        <span class="pill pill--loss">${state.stats.losses} L</span>
        <span class="pill pill--draw">${state.stats.draws} D</span>`;
    }
  }

  document.getElementById('btnQuickMatch').addEventListener('click', () => {
    Sound.select();
    socket.emit('match:quick');
  });

  document.getElementById('btnCreateRoom').addEventListener('click', () => {
    Sound.select();
    socket.emit('room:create');
  });

  const joinBox = document.getElementById('joinBox');
  document.getElementById('btnJoinRoom').addEventListener('click', () => {
    Sound.select();
    joinBox.classList.toggle('hidden');
    document.getElementById('joinCodeInput').focus();
  });
  document.getElementById('btnJoinCancel').addEventListener('click', () => joinBox.classList.add('hidden'));
  document.getElementById('btnJoinConfirm').addEventListener('click', doJoin);
  document.getElementById('joinCodeInput').addEventListener('keydown', e => { if (e.key === 'Enter') doJoin(); });
  function doJoin() {
    const code = document.getElementById('joinCodeInput').value.trim();
    if (!code) return;
    socket.emit('room:join', { code });
    document.getElementById('waitingTitle').textContent = 'Joining room…';
    document.getElementById('waitingSub').textContent = `Connecting to ${code.toUpperCase()}`;
    document.getElementById('roomCodeDisplay').classList.add('hidden');
    showScreen('screen-waiting');
  }

  document.getElementById('btnLeaderboard').addEventListener('click', () => {
    socket.emit('leaderboard:get');
    showScreen('screen-leaderboard');
  });
  document.getElementById('btnLeaderboardBack').addEventListener('click', () => showScreen('screen-menu'));

  document.getElementById('btnAchievements').addEventListener('click', renderAchievements);
  document.getElementById('btnAchievementsBack').addEventListener('click', () => showScreen('screen-menu'));
  function renderAchievements() {
    const wrap = document.getElementById('achievementGrid');
    wrap.innerHTML = '';
    const unlocked = new Set(state.stats?.achievements || []);
    state.achievementsMeta.forEach(a => {
      const card = document.createElement('div');
      card.className = 'achievement-card' + (unlocked.has(a.id) ? ' unlocked' : '');
      card.innerHTML = `
        <div class="achievement-card__icon">${unlocked.has(a.id) ? '🏅' : '🔒'}</div>
        <div class="achievement-card__name">${a.name}</div>
        <div class="achievement-card__desc">${a.desc}</div>`;
      wrap.appendChild(card);
    });
    showScreen('screen-achievements');
  }

  document.getElementById('btnChangeProfile').addEventListener('click', () => {
    if (state.room) socket.emit('room:leave');
    showScreen('screen-start');
  });

  // ---- Waiting screen ----
  document.getElementById('btnCopyCode').addEventListener('click', () => {
    const code = document.getElementById('roomCodeValue').textContent;
    navigator.clipboard?.writeText(code).then(() => toast('Room code copied!'));
  });
  document.getElementById('btnCancelWaiting').addEventListener('click', () => {
    if (state.quickMatchActive) { socket.emit('match:cancel'); state.quickMatchActive = false; }
    if (state.hostingRoom) { socket.emit('room:leave'); state.hostingRoom = false; }
    showScreen('screen-menu');
  });

  // ---- Countdown / versus screen ----
  function setupVersusScreen() {
    const room = state.room;
    if (!room) return;
    const opp = room.players.find(p => !p.isYou);
    document.getElementById('vsYouAvatar').textContent = store.avatar;
    document.getElementById('vsYouName').textContent = store.nickname;
    document.getElementById('vsOppAvatar').textContent = opp?.avatar || '🤖';
    document.getElementById('vsOppName').textContent = opp?.nickname || 'Opponent';
  }

  // ---- Game screen ----
  function setupGameHud(room, round) {
    if (!room) return;
    state.room = room;
    const opp = room.players.find(p => !p.isYou);
    const me = room.players.find(p => p.isYou);
    document.getElementById('hudYouAvatar').textContent = store.avatar;
    document.getElementById('hudYouName').textContent = store.nickname;
    document.getElementById('hudOppAvatar').textContent = opp?.avatar || '🤖';
    document.getElementById('hudOppName').textContent = opp?.nickname || 'Opponent';
    document.getElementById('hudYouScore').textContent = me?.score ?? 0;
    document.getElementById('hudOppScore').textContent = opp?.score ?? 0;
    document.getElementById('hudRound').textContent = `Round ${round || room.round || 1}`;
    document.getElementById('oppChoiceCaption').textContent = opp?.nickname || 'Opponent';
  }

  function resetArenaDiscs() {
    document.getElementById('yourChoiceDisc').textContent = '?';
    document.getElementById('oppChoiceDisc').textContent = '?';
    document.getElementById('oppChoiceDisc').classList.remove('chosen');
    document.getElementById('oppChoiceCaption').textContent = state.room?.players.find(p => !p.isYou)?.nickname || 'Opponent';
    document.querySelectorAll('.move-btn').forEach(b => b.classList.remove('selected'));
  }

  function resetGameScreen() {
    stopTimerLoop();
    state.room = null;
    state.myMove = null;
    document.getElementById('resultOverlay').classList.add('hidden');
    document.getElementById('chatMessages').innerHTML = '';
  }

  function setMoveButtonsEnabled(enabled) {
    document.querySelectorAll('.move-btn').forEach(b => b.disabled = !enabled);
  }

  document.getElementById('moveButtons').addEventListener('click', e => {
    const btn = e.target.closest('.move-btn');
    if (!btn || btn.disabled || state.myMove) return;
    const move = btn.dataset.move;
    state.myMove = move;
    Sound.select();
    document.querySelectorAll('.move-btn').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
    setMoveButtonsEnabled(false);
    const icons = { rock: '✊', paper: '✋', scissors: '✌️' };
    const disc = document.getElementById('yourChoiceDisc');
    disc.textContent = icons[move];
    disc.classList.add('chosen');
    socket.emit('game:move', { move });
  });

  // Move timer bar — driven by requestAnimationFrame so it stays smooth
  // and cheap even on low-power Android devices (single element transform).
  const MOVE_TIME_LIMIT_MS = 12000; // must match server.js MOVE_TIME_LIMIT_MS
  function startTimerLoop() {
    stopTimerLoop();
    const fill = document.getElementById('timerFill');
    function tick() {
      const remaining = Math.max(0, state.moveDeadline - Date.now());
      const pct = Math.max(0, Math.min(1, remaining / MOVE_TIME_LIMIT_MS));
      fill.style.transform = `scaleX(${pct})`;
      if (remaining > 0) state.rafId = requestAnimationFrame(tick);
    }
    tick();
  }
  function stopTimerLoop() {
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }

  document.getElementById('btnLeaveMatch').addEventListener('click', () => {
    socket.emit('room:leave');
    resetGameScreen();
    showScreen('screen-menu');
  });

  document.getElementById('btnRematch').addEventListener('click', () => {
    socket.emit('game:rematch');
    document.getElementById('btnRematch').disabled = true;
    document.getElementById('btnRematch').textContent = 'Waiting…';
    document.getElementById('resultWaitingRematch').classList.remove('hidden');
  });
  document.getElementById('btnBackToMenuFromResult').addEventListener('click', () => {
    socket.emit('room:leave');
    resetGameScreen();
    showScreen('screen-menu');
  });

  // ---- Chat drawer ----
  const chatDrawer = document.getElementById('chatDrawer');
  document.getElementById('chatFab').addEventListener('click', () => {
    state.chatOpen = true;
    chatDrawer.classList.add('open');
    state.unreadChat = 0;
    document.getElementById('chatBadge').classList.add('hidden');
  });
  document.getElementById('btnCloseChat').addEventListener('click', () => {
    state.chatOpen = false;
    chatDrawer.classList.remove('open');
  });
  document.getElementById('chatForm').addEventListener('submit', e => {
    e.preventDefault();
    const input = document.getElementById('chatInput');
    const text = input.value.trim();
    if (!text) return;
    socket.emit('chat:send', { text });
    input.value = '';
  });

  // ---- Top bar: music toggle ----
  const musicBtn = document.getElementById('musicToggle');
  musicBtn.addEventListener('click', () => {
    const on = Sound.toggleMusic();
    musicBtn.textContent = on ? '🔊' : '🔇';
  });
  musicBtn.textContent = store.musicOn ? '🔊' : '🔇';

  // Show connecting state until the socket actually connects.
  setConn('reconnecting');
})();
