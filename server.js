
// ATB_SAFE_LIVE_ROUND_GUARD
function atbIsLiveRound(room) {
  if (!room) return false;
  const st = String(room.status || room.phase || room.state || '').toLowerCase();
  return st === 'playing' || st === 'calling' || st === 'live' || st === 'drawing' || room.inProgress === true || Boolean(room.callingStarted) || Boolean(room.startedAt);
}

function atbLockRoomSnapshot(room) {
  if (!room || !atbIsLiveRound(room)) return;
  if (!room.__atbSnap && room.picks && typeof room.picks.entries === 'function') {
    let cardsSum = 0;
    for (const p of room.picks.values()) {
      cardsSum += (p && Array.isArray(p.cards)) ? p.cards.length : 1;
    }
    room.__atbSnap = {
      entries: Array.from(room.picks.entries()),
      picksSize: room.picks.size,
      cardsSum: cardsSum,
      derash: Number(room.derash || room.prizePool || room.pot || 0)
    };
  }
}

function atbRestoreRoomOnEmit(room) {
  if (!room) return;
  if (!atbIsLiveRound(room)) {
    delete room.__atbSnap;
    return;
  }
  atbLockRoomSnapshot(room);
  const snap = room.__atbSnap;
  if (!snap) return;
  if (room.picks && typeof room.picks.set === 'function') {
    for (const [k, v] of snap.entries) {
      if (!room.picks.has(k)) room.picks.set(k, v);
    }
  }
  if (typeof room.totalCardsCount === 'number' && room.totalCardsCount < snap.cardsSum) {
    room.totalCardsCount = snap.cardsSum;
  }
  if (typeof room.derash === 'number' && room.derash < snap.derash) {
    room.derash = snap.derash;
  }
  if (typeof room.prizePool === 'number' && room.prizePool < snap.derash) {
    room.prizePool = snap.derash;
  }
}


// ATB_SAFE_STAFF_HELPERS
const atbTxStore = new Map();
// ATB_TOP_POOL
const dbUrl = process.env.DATABASE_URL || '';
const { Pool: AtbPool } = require('pg');
const pool = dbUrl ? new AtbPool({ connectionString: dbUrl, ssl: dbUrl.includes('render.com') || dbUrl.includes('sslmode=require') ? { rejectUnauthorized: false } : false }) : null;
if (!pool) console.error('[ATB_DB] DATABASE_URL missing');
(async () => {
  if (!pool) return;
  await pool.query("CREATE TABLE IF NOT EXISTS atb_wallet_txs (tx_id TEXT PRIMARY KEY, user_id TEXT, tx_type TEXT, amount NUMERIC DEFAULT 0, ref_key TEXT, status TEXT DEFAULT 'pending', created_at BIGINT DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT NOW(), payload_json JSONB)");
  await pool.query("CREATE TABLE IF NOT EXISTS atb_approved_refs (ref_key TEXT PRIMARY KEY, tx_id TEXT, user_id TEXT, amount NUMERIC, approved_at TIMESTAMPTZ DEFAULT NOW())");
  const r = await pool.query("SELECT payload_json FROM atb_wallet_txs ORDER BY created_at DESC LIMIT 2000");
  for (const row of r.rows) { const t = row.payload_json; if (t && t.id) atbTxStore.set(String(t.id), t); }
  console.log('[ATB_DB] ready, txs=', r.rows.length);
})().catch((e) => console.error('[ATB_DB]', e.message));
function persistWalletTx(tx) {
  if (!pool || !tx || !tx.id) return;
  pool.query(
    "INSERT INTO atb_wallet_txs (tx_id, user_id, tx_type, amount, ref_key, status, created_at, payload_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) ON CONFLICT (tx_id) DO UPDATE SET status = EXCLUDED.status, updated_at = NOW(), payload_json = EXCLUDED.payload_json",
    [String(tx.id), String(tx.userId || ''), tx.type || 'deposit', Number(tx.amount || 0), String(tx.ref || ''), tx.status || 'pending', tx.createdAt || Date.now(), JSON.stringify(tx)]
  ).catch((e) => console.error('[ATB_TX_SAVE]', e.message));
}

// ATB_REF_AND_BAL_SYNC
const atbApprovedRefs = new Set();
const atbUsedRefs = new Set();
const atbBalanceDelta = new Map();
const atbRefundedTxIds = new Set();
function normRef(r) {
  return String(r || '').trim().toUpperCase().replace(/\s+/g, '');
}
function adjustPlayerBalance(userId, delta) { // ATB_BLOCK_REJECT_ADD
  if (arguments[2] === 'withdraw_reject') return;
  const uid = String(userId || '').trim();
  if (!uid) return;
  const prev = Number(atbBalanceDelta.get(uid) || 0);
  const next = Number((prev + Number(delta || 0)).toFixed(2));
  atbBalanceDelta.set(uid, next);
  if (typeof pool !== 'undefined' && pool && typeof pool.query === 'function') {
    pool.query(
      "INSERT INTO atb_balance_deltas (user_id, delta, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (user_id) DO UPDATE SET delta = EXCLUDED.delta, updated_at = NOW()",
      [String(uid), Number(next || 0)]
    ).catch((e) => console.error('[ATB_TX_PERSIST_ERR]', e && e.message ? e.message : e));
  }
  try {
    if (typeof io !== 'undefined' && io && typeof io.emit === 'function') {
      io.emit('balance_update', { userId: uid, delta: Number(delta || 0), balanceDelta: next });
    }
  } catch (_) {}
}


const extraStaff = new Set(); // added with /addstaff, kept in the database
const splitIds = (v) => String(v || '').split(',').map(s => s.trim()).filter(Boolean);
function getStaffChatIds() {
  const env = splitIds(process.env.STAFF_CHAT_IDS || process.env.ADMIN_CHAT_ID);
  return Array.from(new Set([...env, ...extraStaff]));
}
// only the owner may change the staff list
function getOwnerId() {
  return splitIds(process.env.ADMIN_CHAT_ID)[0] || splitIds(process.env.STAFF_CHAT_IDS)[0] || '';
}
async function tgApi(method, payload) {
  const token = process.env.BOT_TOKEN || (typeof BOT_TOKEN !== 'undefined' ? BOT_TOKEN : '');
  if (!token) return { ok: false, error: 'missing BOT_TOKEN' };
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return r.json().catch(() => ({ ok: false, error: 'invalid_json' }));
}
async function notifyStaffTx(tx) {
  const chats = getStaffChatIds();
  if (!chats.length) return [{ ok: false, error: 'empty STAFF_CHAT_IDS' }];
  const kindLabel = tx.type === 'withdraw' ? '⬆️ ወጪ (Withdraw)' : '⬇️ ገቢ (Deposit)';
  const text = [
    `${kindLabel} ጥያቄ #${tx.id}`,
    `👤 ተጫዋች: ${tx.username || 'user'} (ID: ${tx.userId})`,
    `📱 ስልክ: ${tx.phone || '—'}`,
    `💰 መጠን: ${tx.amount} ብር`,
    tx.ref ? `🧾 Ref: ${tx.ref}` : '',
    `📌 ሁኔታ: ${tx.status}`
  ].filter(Boolean).join('\n');

  const results = [];
  for (const chatId of chats) {
    const res = await tgApi('sendMessage', {
      chat_id: chatId,
      text,
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Approve', callback_data: `tx_approve:${tx.id}` },
          { text: '❌ Reject', callback_data: `tx_reject:${tx.id}` }
        ]]
      }
    });
    results.push({ chatId, res });
  }
  return results;
}

const userPhonesMap = new Map();
const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const STAKES = [5, 10, 20];
const PICK_SECONDS = 60;
const NEXT_PICK_SECONDS = 5;
const DERASH_RATE = 0.75;

const createWallet = require('./wallet');
const { verifyInitData } = require('./telegramAuth');
const wallet = createWallet(pool);
const refund = () => wallet.refundAbandoned().catch((e) => console.error('[REFUND]', e.message));
refund();
setInterval(refund, 5 * 60 * 1000);
async function pushBalance(socketId, uid) {
  try { io.to(socketId).emit('balance_update', { balance: (await wallet.get(uid)).balance }); }
  catch (e) { console.error('[WALLET_PUSH]', e.message); }
}
io.use((socket, next) => {
  const check = verifyInitData(socket.handshake.auth && socket.handshake.auth.initData, process.env.BOT_TOKEN);
  socket.data.uid = check.ok && check.user ? String(check.user.id) : null;
  // public winner label: verified Telegram name (never the phone number) + player id
  if (socket.data.uid) {
    const u = check.user;
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || (u.username ? '@' + u.username : 'ተጫዋች');
    socket.data.label = name.replace(/[<>&"'`]/g, '').slice(0, 30) + ' • ID ' + socket.data.uid;
  }
  next();
});
// Telegram must send the secret set with setWebhook(secret_token=...)
app.use('/webhook', (req, res, next) => {
  const secret = process.env.WEBHOOK_SECRET;
  if (secret && req.headers['x-telegram-bot-api-secret-token'] !== secret) return res.sendStatus(401);
  next();
});

app.use(express.static(__dirname));
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

function buildCardBoard(seed) {
  const ranges = [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75]];
  const cols = ranges.map(([a, b], idx) => {
    const arr = [];
    for (let n = a; n <= b; n++) arr.push(n);
    for (let i = arr.length - 1; i > 0; i--) {
      const j = (i * 7 + seed * (idx + 3)) % (i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr.slice(0, 5);
  });
  cols[2][2] = "FREE";
  const cells = [];
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) cells.push(cols[c][r]);
  }
  return cells;
}

function findWinningPattern(board, drawnSet) {
  const marked = (idx) => board[idx] === "FREE" || drawnSet.has(board[idx]);
  for (let r = 0; r < 5; r++) {
    const idxs = [r * 5, r * 5 + 1, r * 5 + 2, r * 5 + 3, r * 5 + 4];
    if (idxs.every(marked)) return { name: `ወደጎን (Row ${r + 1})`, indices: idxs };
  }
  for (let c = 0; c < 5; c++) {
    const idxs = [c, 5 + c, 10 + c, 15 + c, 20 + c];
    if (idxs.every(marked)) return { name: `ወደታች (Col ${c + 1})`, indices: idxs };
  }
  if ([0, 6, 12, 18, 24].every(marked)) return { name: "አግዳሚ (Diagonal ↘)", indices: [0, 6, 12, 18, 24] };
  if ([4, 8, 12, 16, 20].every(marked)) return { name: "አግዳሚ (Diagonal ↙)", indices: [4, 8, 12, 16, 20] };
  if ([0, 4, 20, 24].every(marked)) return { name: "አራቱን ማዕዘናት (Four Corners)", indices: [0, 4, 20, 24] };
  return null;
}

const players = new Map();
const rooms = new Map();

for (const s of STAKES) {
  rooms.set(s, {
    stake: s,
    status: "picking",
    timeLeft: PICK_SECONDS,
    roundId: null,
    pool: [],
    drawn: [],
    picks: new Map(),
    pickTimer: null,
    drawTimer: null,
    nextTimer: null
  });
}

function getTakenCards(room) {
  const taken = [];
  for (const p of room.picks.values()) {
    for (const c of p.cards) taken.push(c);
  }
  return taken;
}

function getTotalCardsCount(room) {
  let sum = 0;
  for (const p of room.picks.values()) sum += p.cards.length;
  return sum;
}

function emitRoomState(room) {
  if (typeof atbRestoreRoomOnEmit === "function") atbRestoreRoomOnEmit(room);
  const totalCardsCount = getTotalCardsCount(room);
  io.emit("room_state", {
    stake: room.stake,
    status: room.status,
    timeLeft: room.timeLeft,
    connectedPlayersCount: room.picks.size,
    playersCount: atbComputeRoomPlayerDisplayCount(room, totalCardsCount),
    people: playerCount(Array.from(room.picks.values())),
    totalCardsCount,
    takenCards: getTakenCards(room)
  });
}


// ATB_LOCK_LIVE_PLAYERS

// ATB_COUNT_TOTAL_CARDS_AS_PLAYERS

// ATB_FREEZE_LIVE_ROUND_STATE
function atbIsRoundLocked(room) {
  if (!room) return false;
  const st = String(room.status || room.phase || room.state || '').toLowerCase();
  return st === 'playing' || st === 'calling' || st === 'live' || st === 'drawing' || room.inProgress === true || Boolean(room.callingStarted) || Boolean(room.startedAt);
}

function atbSnapshotLiveRound(room) {
  if (!room || !atbIsRoundLocked(room)) return;
  if (!room.__liveSnapshot) {
    const cardsCount =
      (room.cards && (room.cards.size || (Array.isArray(room.cards) ? room.cards.length : Object.keys(room.cards).length))) ||
      Number(room.playersCount) ||
      0;
    room.__liveSnapshot = {
      playersCount: Math.max(Number(room.playersCount) || 0, cardsCount),
      derash: Number(room.derash || room.prizePool || room.pot || 0),
      cards: room.cards
    };
  }
}

function atbRestoreLiveRoundIfDropped(room) {
  if (!room || !atbIsRoundLocked(room)) {
    if (room) delete room.__liveSnapshot;
    return;
  }
  atbSnapshotLiveRound(room);
  const snap = room.__liveSnapshot;
  if (!snap) return;
  if (snap.cards && !room.cards) room.cards = snap.cards;
  if (Number(room.playersCount || 0) < snap.playersCount) room.playersCount = snap.playersCount;
  if (Number(room.derash || 0) < snap.derash) room.derash = snap.derash;
  if (typeof room.prizePool === 'number' && room.prizePool < snap.derash) room.prizePool = snap.derash;
}

function atbComputeRoomPlayerDisplayCount(room, fallbackCount) {
  if (!room) return Number(fallbackCount) || 0;
  let totalCards = 0;
  if (room.cards && typeof room.cards === 'object') {
    if (room.cards instanceof Map) totalCards = room.cards.size;
    else if (Array.isArray(room.cards)) totalCards = room.cards.length;
    else totalCards = Object.keys(room.cards).length;
  }
  if (!totalCards && room.selectedCards && typeof room.selectedCards === 'object') {
    if (room.selectedCards instanceof Map) {
      for (const v of room.selectedCards.values()) {
        totalCards += Array.isArray(v) ? v.length : (v ? 1 : 0);
      }
    } else if (Array.isArray(room.selectedCards)) {
      totalCards = room.selectedCards.length;
    } else {
      for (const k of Object.keys(room.selectedCards)) {
        const v = room.selectedCards[k];
        totalCards += Array.isArray(v) ? v.length : (v ? 1 : 0);
      }
    }
  }
  const base = Math.max(totalCards, Number(fallbackCount) || 0, Number(room.playersCount) || 0);
  if (typeof atbGetLockedPlayerCount === 'function') {
    return atbGetLockedPlayerCount(room, base);
  }
  return base;
}

function atbGetLockedPlayerCount(room, fallbackCount) {
  if (!room) return Number(fallbackCount) || 0;
  const isLive = room.status === 'playing' || room.phase === 'playing' || room.inProgress === true || Boolean(room.startedAt);
  const current = Number(fallbackCount || room.playersCount || (room.players && (room.players.size || room.players.length)) || 0);
  if (isLive) {
    if (!room.lockedPlayerCount || room.lockedPlayerCount < current) {
      room.lockedPlayerCount = current;
    }
    return room.lockedPlayerCount;
  }
  room.lockedPlayerCount = current;
  return current;
}

function sendStatus(target, room) {
  target.emit("room_status", { stake: room.stake, status: room.status });
}

function startPicking(room) {
  clearTimeout(room.drawTimer);
  clearTimeout(room.nextTimer);
  clearInterval(room.pickTimer);

  room.status = "picking";
  room.timeLeft = PICK_SECONDS;
  room.drawn = [];
  room.picks.clear();
  sendStatus(io, room);
  emitRoomState(room);
  runPickTimer(room);
}

const MIN_PLAYERS = 2;
const playerCount = (entries) => new Set(entries.map((e) => e.uid)).size;
// not enough real players: keep the picked cards, charge nothing, count down again
function waitForPlayers(room) {
  room.status = "picking";
  room.timeLeft = PICK_SECONDS;
  sendStatus(io, room);
  for (const sockId of room.picks.keys()) io.to(sockId).emit("waiting_players", { stake: room.stake });
  runPickTimer(room);
}

function runPickTimer(room) {
  clearInterval(room.pickTimer);
  room.pickTimer = setInterval(() => {
    room.timeLeft -= 1;
    io.emit("pick_tick", { stake: room.stake, timeLeft: room.timeLeft });
    if (room.timeLeft <= 0) {
      clearInterval(room.pickTimer);
      startRound(room);
    }
  }, 1000);
}

async function startRound(room) {
  if (room.picks.size === 0) {
    startPicking(room);
    return;
  }

  if (playerCount(Array.from(room.picks.values())) < MIN_PLAYERS) {
    waitForPlayers(room);
    return;
  }

  room.status = "charging";
  sendStatus(io, room);
  const roundKey = room.stake + ':' + Date.now();
  const paid = [];
  for (const [sockId, entry] of Array.from(room.picks.entries())) {
    let ok = false;
    try { ok = await wallet.charge(entry.uid, entry.cards.length * room.stake, roundKey, `stake:${roundKey}:${sockId}`); }
    catch (e) { console.error('[CHARGE]', e.message); }
    if (ok) { paid.push([sockId, entry]); pushBalance(sockId, entry.uid); }
    else io.to(sockId).emit("cards_confirmed", { stake: room.stake, cardNumbers: [] });
  }
  room.picks.clear();
  for (const [k, v] of paid) room.picks.set(k, v);
  if (playerCount(paid.map(([, e]) => e)) < MIN_PLAYERS) {
    try { await wallet.cancelRound(roundKey); } catch (e) { console.error('[CANCEL]', e.message); }
    paid.forEach(([sockId, e]) => pushBalance(sockId, e.uid));
    waitForPlayers(room);
    return;
  }

  const totalCardsCount = getTotalCardsCount(room);
  room.roundKey = roundKey;
  room.status = "playing";
  sendStatus(io, room);
  room.roundId = "R-" + Date.now().toString(36).toUpperCase().slice(-5);
  room.pool = Array.from({ length: 75 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
  room.drawn = [];

  io.emit("game_started", {
    stake: room.stake,
    roundId: room.roundId,
    connectedPlayersCount: room.picks.size,
    playersCount: atbComputeRoomPlayerDisplayCount(room, totalCardsCount),
    people: playerCount(Array.from(room.picks.values())),
    totalCardsCount
  });

  room.drawTimer = setInterval(() => drawBall(room), 2200);
}

function drawBall(room) {
  if (room.status !== "playing") return;
  if (!room.pool.length) {
    finishRoundNoWinner(room);
    return;
  }

  const ball = room.pool.pop();
  room.drawn.push(ball);
  io.emit("ball_drawn", { stake: room.stake, ball, drawn: room.drawn });

  const drawnSet = new Set(room.drawn);
  const winners = [];

  for (const [sockId, entry] of room.picks.entries()) {
    for (const cardNum of entry.cards) {
      const board = buildCardBoard(cardNum);
      const pattern = findWinningPattern(board, drawnSet);
      if (pattern) {
        winners.push({
          socketId: sockId,
          uid: entry.uid,
          username: entry.username,
          cardNum,
          pattern
        });
      }
    }
  }

  if (winners.length > 0) {
    clearInterval(room.drawTimer);
    room.status = "finished";
    sendStatus(io, room);

    const totalCardsCount = getTotalCardsCount(room);
    const totalPrize = Number((totalCardsCount * room.stake * DERASH_RATE).toFixed(2));
    const sharePerWinner = Number((totalPrize / winners.length).toFixed(2));

    
// ATB_LATEST_USERNAMES_MAP
const atbLatestUsernames = new Map();
function atbResolveWinnerName(w) {
  const raw = String((w && w.username) || '').trim();
  const uid = String((w && (w.userId || w.telegramId || w.telegram_id)) || '').trim();
  const mapped = uid ? atbLatestUsernames.get(uid) : '';
  if (mapped && (!raw || /^@?user_\d+$/i.test(raw) || /^id:\d+$/i.test(raw))) {
    return mapped;
  }
  return raw || mapped || (uid ? 'user_' + uid : 'Winner');
}

const winnersPayload = winners.map((w) => ({
      username: atbResolveWinnerName(w),
      cardNum: w.cardNum,
      pattern: w.pattern,
      prize: sharePerWinner
    }));

    wallet.settle(room.roundKey, winners.map((w) => ({ uid: w.uid, amount: sharePerWinner, cardNum: w.cardNum })))
      .then(() => winners.forEach((w) => pushBalance(w.socketId, w.uid)))
      .catch((e) => console.error('[SETTLE]', e.message));

    io.emit("round_winner", {
      stake: room.stake,
      roundId: room.roundId,
      totalPrize,
      winners: winnersPayload,
      winner: winnersPayload[0],
      nextPickSeconds: NEXT_PICK_SECONDS
    });

    room.nextTimer = setTimeout(() => startPicking(room), NEXT_PICK_SECONDS * 1000);
  }
}

function finishRoundNoWinner(room) {
  clearInterval(room.drawTimer);
  wallet.settle(room.roundKey, []).catch((e) => console.error('[SETTLE]', e.message));
  room.status = "finished";
  sendStatus(io, room);
  io.emit("round_winner", {
    stake: room.stake,
    roundId: room.roundId,
    totalPrize: 0,
    winners: [],
    winner: null,
    nextPickSeconds: NEXT_PICK_SECONDS
  });
  room.nextTimer = setTimeout(() => startPicking(room), NEXT_PICK_SECONDS * 1000);
}

io.on("connection", (socket) => {
  players.set(socket.id, { username: "@player" });
  for (const room of rooms.values()) sendStatus(socket, room);
  if (socket.data.uid) pushBalance(socket.id, socket.data.uid);

  socket.on("register_player", ({ username } = {}) => {
    const p = players.get(socket.id);
    if (!p) return;
    if (typeof username === "string" && username.trim()) p.username = username.trim();
  });

  socket.on("select_cards", async ({ stake, cardNumbers } = {}) => {
    const room = rooms.get(Number(stake));
    if (!room || room.status !== "picking") return;

    const p = players.get(socket.id) || { username: "@player" };
    const cleanCards = Array.from(
      new Set(
        (Array.isArray(cardNumbers) ? cardNumbers : [])
          .map(Number)
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= 500)
      )
    ).slice(0, 2);

    const uid = socket.data.uid;
    const seq = (socket.data.seq = (socket.data.seq || 0) + 1);
    let available = 0;
    if (uid && cleanCards.length) {
      try { available = (await wallet.get(uid)).available; } catch (e) { console.error('[WALLET]', e.message); }
    }
    if (seq !== socket.data.seq || room.status !== "picking" || !socket.connected) return;
    if (cleanCards.length * room.stake > available) cleanCards.length = Math.floor(Math.max(0, available) / room.stake);

    const takenByOthers = new Set();
    for (const [sid, entry] of room.picks.entries()) {
      if (sid !== socket.id) entry.cards.forEach((c) => takenByOthers.add(c));
    }

    const allowed = cleanCards.filter((c) => !takenByOthers.has(c));
    if (allowed.length) room.picks.set(socket.id, { uid, username: socket.data.label, cards: allowed });
    else room.picks.delete(socket.id);

    socket.emit("cards_confirmed", { stake: room.stake, cardNumbers: allowed });
    emitRoomState(room);
  });

  socket.on("disconnect", () => {
    if (typeof room !== "undefined" && typeof atbIsRoundLocked === "function" && atbIsRoundLocked(room)) { atbRestoreLiveRoundIfDropped(room); return; }
    players.delete(socket.id);
    for (const room of rooms.values()) {
      const isLiveRound = room.status === "playing" || room.status === "calling" || room.phase === "playing" || room.phase === "calling" || room.inProgress === true;
    if (!isLiveRound && room.picks.delete(socket.id)) emitRoomState(room);
    }
  });
});


const { recordDeposit, recordWithdrawal, getStaffReport } = require('./payments');
async function getVerifiedPhoneForUser(uid) {
  const key = String(uid || "").trim();
  if (!key) return "";
  if (typeof userPhonesMap !== "undefined" && userPhonesMap && typeof userPhonesMap.get === "function") {
    const cached = userPhonesMap.get(key);
    if (cached) return typeof normalizeEtPhone === "function" ? normalizeEtPhone(cached) : String(cached);
  }
  if (typeof pool !== "undefined" && pool && typeof pool.query === "function") {
    try {
      const r = await pool.query(
        "SELECT phone, phone_verified FROM users WHERE telegram_id::text = $1 OR user_id::text = $1 LIMIT 1",
        [key]
      );
      const row = r && r.rows && r.rows[0];
      if (row && row.phone) {
        const norm = typeof normalizeEtPhone === "function" ? normalizeEtPhone(row.phone) : String(row.phone);
        if (typeof userPhonesMap !== "undefined" && userPhonesMap && typeof userPhonesMap.set === "function") {
          userPhonesMap.set(key, norm);
        }
        return norm;
      }
    } catch (_) {}
  }
  return "";
}
const { requireAdminKey, requireTelegramAuth } = require('./telegramAuth');

app.post('/api/wallet/deposit', requireTelegramAuth, (req, res) => {
  try {
    const data = recordDeposit({ ...req.body, staffName: req.body.staffName || 'habtom' });
    // ATB_WD_RESPONSE_NORMALIZED
      const outTx = wdTx || data;
      res.json({ ok: true, txId: outTx && outTx.id ? outTx.id : '', status: (outTx && outTx.status) || 'pending', ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/wallet/withdraw', requireTelegramAuth, async (req, res) => {
  try {
    const authUid = req.tgUser && req.tgUser.id ? String(req.tgUser.id) : "";
    const payload = { ...req.body, staffName: req.body.staffName || 'habtom' };
    if (authUid) payload.userId = authUid;
    // ATB_WITHDRAW_NO_CONTACT_GUARD: bypassed
    const data = recordWithdrawal(payload);
      // ATB_WD_NOTIFY_STAFF
      const wdTx = (data && (data.tx || data.transaction || data.withdraw || (data.id ? data : null))) || null;
      if (wdTx && typeof notifyStaffTx === 'function') {
        Promise.resolve(notifyStaffTx(wdTx))
          .then((r) => console.log('[ATB_WD_TG] sent', wdTx.id || '', JSON.stringify(r)))
          .catch((e) => console.error('[ATB_WD_TG] err', e && e.message || e));
      }
    res.json({ ok: true, ...data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/api/admin/reports/staff', requireAdminKey, (req, res) => {
  res.json({ ok: true, staff: getStaffReport(req.query.date || '') });
});

for (const room of rooms.values()) startPicking(room);


/* ATB_BOT_WEBHOOK */
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const REQUIRED_CHANNEL = (process.env.CHANNEL_USERNAME || process.env.REQUIRED_CHANNEL || '@abaytanabingo').trim();
const APP_URL = process.env.APP_URL || 'https://abay-tana-bingo.onrender.com';

let paymentsMod = {};
try { paymentsMod = require('./payments'); } catch (_) {}

async function grantWelcomeBonusIfNeeded(userId) {
  if (!userId) return;
  const uid = String(userId).trim();
  if (typeof paymentsMod.ensurePlayerWelcomeBonus === 'function') {
    try { await paymentsMod.ensurePlayerWelcomeBonus(uid); return; } catch (_) {}
  }
  if (!process.env.DATABASE_URL) return;
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
// ATB_PERSISTENT_WALLET_TXS_INIT
(async () => {
  try {
    if (typeof pool === 'undefined' || !pool || typeof pool.query !== 'function') return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS atb_wallet_txs (
        tx_id TEXT PRIMARY KEY,
        user_id TEXT,
        tx_type TEXT,
        amount NUMERIC DEFAULT 0,
        ref_key TEXT,
        status TEXT DEFAULT 'pending',
        created_at BIGINT DEFAULT 0,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        payload_json JSONB
      )
    `);
    const r = await pool.query("SELECT tx_id, payload_json FROM atb_wallet_txs ORDER BY created_at DESC LIMIT 2000");
    for (const row of r.rows || []) {
      const tx = row && row.payload_json ? row.payload_json : null;
      if (tx && tx.id) {
        atbTxStore.set(String(tx.id), tx);
      }
    }
  } catch (e) {
    console.error("atb_wallet_txs init error:", e && e.message ? e.message : e);
  }
})();

// ATB_PERSISTENT_WALLET_TXS
function persistWalletTx(tx) {
  globalThis.persistWalletTx = persistWalletTx;
try {
    if (!tx || !tx.id) return;
    if (typeof pool === 'undefined' || !pool || typeof pool.query !== 'function') return;
    pool.query(
      `INSERT INTO atb_wallet_txs (tx_id, user_id, tx_type, amount, ref_key, status, created_at, updated_at, payload_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8::jsonb)
       ON CONFLICT (tx_id) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         tx_type = EXCLUDED.tx_type,
         amount = EXCLUDED.amount,
         ref_key = EXCLUDED.ref_key,
         status = EXCLUDED.status,
         updated_at = NOW(),
         payload_json = EXCLUDED.payload_json`,
      [
        String(tx.id),
        String(tx.userId || tx.user_id || ''),
        String(tx.type || 'deposit'),
        Number(tx.amount || 0),
        String(tx.ref || ''),
        String(tx.status || 'pending'),
        Number(tx.createdAt || Date.now()),
        JSON.stringify(tx)
      ]
    ).catch(() => {});
  } catch (_) {}
}

// ATB_PERSISTENT_BALANCE_DELTAS
(async () => {
  try {
    if (typeof pool === 'undefined' || !pool || typeof pool.query !== 'function') return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS atb_balance_deltas (
        user_id TEXT PRIMARY KEY,
        delta NUMERIC NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    const r = await pool.query("SELECT user_id, delta FROM atb_balance_deltas");
      // ATB_DELTA_HYDRATED
    for (const row of r.rows || []) {
      if (row && row.user_id) {
        atbBalanceDelta.set(String(row.user_id), Number(row.delta || 0));
      }
    }
  } catch (e) {
    console.error("atb_balance_deltas init error:", e && e.message ? e.message : e);
  }
})();
// ATB_PERSISTENT_APPROVED_REFS
(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS atb_approved_refs (
        ref_key TEXT PRIMARY KEY,
        tx_id TEXT,
        user_id TEXT,
        amount NUMERIC,
        approved_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    const r = await pool.query("SELECT ref_key FROM atb_approved_refs");
    for (const row of r.rows || []) {
      if (row && row.ref_key) {
        atbApprovedRefs.add(String(row.ref_key));
        atbUsedRefs.add(String(row.ref_key));
      }
    }
  } catch (e) {
    console.error("atb_approved_refs init error:", e && e.message ? e.message : e);
  }
})();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO wallets (user_id, balance) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING',
      [uid, 20]
    );
    await client.query(
      `INSERT INTO transactions (user_id, type, amount, status, reference, created_at)
       VALUES ($1, 'bonus', 20, 'completed', $2, NOW())
       ON CONFLICT DO NOTHING`,
      [uid, 'WELCOME_' + uid]
    );
    await client.query('COMMIT');
  } catch (_) {
    await client.query('ROLLBACK').catch(() => {});
  } finally {
    client.release();
    await pool.end().catch(() => {});
  }
}

async function sendTelegramMessage(chatId, text, replyMarkup) {
  if (!BOT_TOKEN) return;
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      reply_markup: replyMarkup || undefined,
    }),
  }).catch(() => {});
}


// ATB_WEBHOOK_CMD_REPLY
const ATB_BOT_TOKEN = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';
const ATB_APP_URL = process.env.WEBAPP_URL || process.env.RENDER_EXTERNAL_URL || 'https://abay-tana-bingo.onrender.com';

async function atbSendTg(chatId, text, replyMarkup) {
  const payload = { chat_id: chatId, text };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const r = await fetch('https://api.telegram.org/bot' + ATB_BOT_TOKEN + '/sendMessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return r.json().catch(() => null);
}

const promoCommand = require('./promo')(pool, getOwnerId);

const reports = require('./reports')(pool, (chatId, text) => atbSendTg(chatId, text));
// send in the background, then tell the owner how many got it
function announce(ownerChat, text) {
  reports.broadcast(text)
    .then((r) => atbSendTg(ownerChat, r ? `📣 ለ${r.sent}/${r.total} ተጫዋቾች ተልኳል።` : '⏳ ሌላ ማስታወቂያ እየተላከ ነው።'))
    .catch((e) => console.error('[ANNOUNCE]', e.message));
}

// ATB_STAFF_COMMANDS
const staffReady = pool
  ? pool.query('CREATE TABLE IF NOT EXISTS atb_staff (user_id TEXT PRIMARY KEY, added_at TIMESTAMPTZ DEFAULT NOW())')
      .then(() => pool.query('SELECT user_id FROM atb_staff'))
      .then((r) => r.rows.forEach((row) => extraStaff.add(String(row.user_id))))
  : Promise.resolve();
staffReady.catch((e) => console.error('[STAFF_INIT]', e.message));

async function atbStaffCommand(cmd, arg, fromId) {
  if (cmd === '/myid') return 'የእርስዎ ID: ' + fromId;
  if (fromId !== getOwnerId()) return '⛔ ይህ ትዕዛዝ ለባለቤቱ ብቻ ነው።';
  await staffReady;
  if (cmd === '/staff') return '👑 ባለቤት: ' + getOwnerId() + '\n👥 ስታፎች:\n' + getStaffChatIds().join('\n');
  if (!/^\d{5,15}$/.test(arg)) return 'አጠቃቀም: ' + cmd + ' 123456789';
  if (!pool) return '⚠️ database የለም።';
  if (cmd === '/addstaff') {
    await pool.query('INSERT INTO atb_staff (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [arg]);
    extraStaff.add(arg);
    return '✅ ' + arg + ' ስታፍ ሆኗል። ጥያቄ እንዲደርሰው ቦቱ ላይ /start ማለት አለበት።';
  }
  await pool.query('DELETE FROM atb_staff WHERE user_id = $1', [arg]);
  extraStaff.delete(arg);
  return getStaffChatIds().includes(arg)
    ? '⚠️ ' + arg + ' በ Render Environment ውስጥ ስላለ እዚያ ማጥፋት አለብዎት።'
    : '🗑 ' + arg + ' ከስታፍ ተወግዷል።';
}

app.use('/webhook', express.json(), async (req, res, next) => {
  try {
    const upd = req.body || {};
    const msg = upd.message || upd.edited_message;
    if (msg && msg.chat && typeof msg.text === 'string') {
      const cmd = msg.text.trim().split(/\s+/)[0].split('@')[0].toLowerCase();
      const webBtn = (label) => ({
        inline_keyboard: [[{ text: label, web_app: { url: ATB_APP_URL } }]]
      });
      if (['/myid', '/staff', '/addstaff', '/removestaff'].includes(cmd) && msg.chat.type === 'private') {
        const arg = msg.text.trim().split(/\s+/)[1] || '';
        const text = await atbStaffCommand(cmd, arg, String(msg.from && msg.from.id || ''))
          .catch((e) => { console.error('[STAFF_CMD]', e.message); return '⚠️ አልተሳካም፣ እንደገና ይሞክሩ።'; });
        await atbSendTg(msg.chat.id, text);
        return res.status(200).json({ ok: true });
      }
      const fromId = String(msg.from && msg.from.id || '');
      if (msg.chat.type === 'private' && fromId) reports.remember(fromId).catch(() => {});
      if (['/report', '/announce', '/mute', '/unmute'].includes(cmd) && msg.chat.type === 'private') {
        const rest = msg.text.trim().slice(msg.text.trim().split(/\s+/)[0].length).trim();
        let text;
        try {
          if (cmd === '/mute' || cmd === '/unmute') text = await reports.mute(fromId, cmd === '/mute');
          else if (fromId !== getOwnerId()) text = '⛔ ይህ ትዕዛዝ ለባለቤቱ ብቻ ነው።';
          else if (cmd === '/report') text = await reports.report(rest || undefined);
          else if (!rest) text = 'አጠቃቀም: /announce መልእክትዎ';
          else { announce(msg.chat.id, '📣 ' + rest); text = 'በመላክ ላይ...'; }
        } catch (e) {
          console.error('[REPORTS]', e.message);
          text = '⚠️ አልተሳካም፣ እንደገና ይሞክሩ።';
        }
        await atbSendTg(msg.chat.id, text);
        return res.status(200).json({ ok: true });
      }
      if (['/gift', '/bonus', '/bonus50'].includes(cmd) && msg.chat.type === 'private') {
        const uid = String(msg.from && msg.from.id || '');
        const text = await promoCommand(cmd, msg.text.trim().split(/\s+/).slice(1), uid)
          .catch((e) => { console.error('[PROMO]', e.message); return '⚠️ አልተሳካም፣ እንደገና ይሞክሩ።'; });
        await atbSendTg(msg.chat.id, text);
        if (cmd === '/bonus50' && text.startsWith('✅')) {
          announce(msg.chat.id, '🎁 የ50 ብር ቦነስ ተከፍቷል! ለመውሰድ /bonus ይላኩ።\n' + text.slice(2) + '\nℹ️ ለማውጣት አንድ የጸደቀ ገቢ ያስፈልጋል፤ ቦነሱም በጨዋታ ላይ መዋል አለበት።');
        }
        return res.status(200).json({ ok: true });
      }
      const replies = {
        '/register': ['📝 ምዝገባ በMini App ውስጥ ይከናወናል። 20 ብር የመጀመሪያ ቦነስ ተግባራዊ ነው።', webBtn('📝 ምዝገባ / Mini App')],
        '/play': ['🎮 ጨዋታ ለመጀመር ከታች ያለውን ቁልፍ ይጫኑ።', webBtn('🎮 ጨዋታ ጀምር')],
        '/deposit': ['⬇️ ገቢ (Deposit) ለማድረግ Mini App Wallet ይክፈቱ (ዝቅተኛ 20 ብር)።', webBtn('⬇️ ገቢ አስገባ')],
        '/balance': ['💼 ቀሪ ሂሳብዎን በWallet ውስጥ ይመልከቱ።', webBtn('💼 ቀሪ ሂሳብ')],
        '/withdraw': ['⬆️ ወጪ (Withdraw) ለማድረግ Mini App Wallet ይክፈቱ (ዝቅተኛ 200 ብር)።', webBtn('⬆️ ወጪ አድርግ')],
        '/transfer': ['💸 የገንዘብ ዝውውር አገልግሎት በቅርቡ በWallet ይገኛል።', webBtn('💸 Wallet ክፈት')],
        '/invite': ['👥 ጓደኛ ይጋብዙ:\nhttps://t.me/abaytanabingo_bot?start=ref_' + msg.from.id, null],
        '/support': ['🛟 ድጋፍ ለማግኘት @habtishEthiopia12 ያነጋግሩ።', null]
      };
      if (replies[cmd]) {
        await atbSendTg(msg.chat.id, replies[cmd][0], replies[cmd][1]);
        return res.status(200).json({ ok: true });
      }
    }
  } catch (e) {
    console.error('[ATB_WEBHOOK_CMD] err:', e && e.message ? e.message : e);
  }
  return next();
});

app.post('/webhook', express.json(), async (req, res) => {
  try {
    const update = req.body || {};
    
    // ATB_WEBHOOK_AUDIT_DIRECT
    if (update.message && typeof update.message.text === 'string' && update.message.text.trim().startsWith('/audit')) {
      try {
        if (typeof handleAuditTelegramUpdate === 'function') {
          await handleAuditTelegramUpdate(update);
        }
      } catch (e) {
        console.error('audit webhook error:', e && e.message ? e.message : e);
      }
      return res.status(200).json({ ok: true });
    }
    if (update.callback_query && update.callback_query.data) {
      const cq = update.callback_query;
    // ATB_FAST_CQ_ACK
    if (cq && cq.id && typeof tgApi === 'function') {
      tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: '⏳ በመስራት ላይ...' }).catch(() => {});
    }
    
      const actorId = String(cq.from && cq.from.id || '');
      const allowedChats = getStaffChatIds();
      const isAuthorized = !allowedChats.length || allowedChats.includes(String(cq.message && cq.message.chat && cq.message.chat.id || ''));
      const [action, txId] = String(cq.data).split(':');

      if ((action === 'tx_approve' || action === 'tx_reject') && txId) {
        // ATB_TX_SYNC_STATUS
      let tx = atbTxStore.get(txId);
      if (typeof pool !== 'undefined' && pool && typeof pool.query === 'function') {
        try {
          const r = await pool.query(
            'SELECT tx_id, user_id, tx_type, amount, ref_key, status, created_at, payload_json FROM atb_wallet_txs WHERE tx_id = $1 LIMIT 1',
            [txId]
          );
          const row = r.rows && r.rows[0];
          if (row) {
            const payload = row.payload_json && typeof row.payload_json === 'object' ? row.payload_json : {};
            const dbTx = Object.assign({
              id: String(row.tx_id),
              type: row.tx_type || 'deposit',
              amount: Number(row.amount || 0),
              userId: String(row.user_id || ''),
              ref: String(row.ref_key || ''),
              status: String(row.status || 'pending'),
              createdAt: Number(row.created_at || Date.now())
            }, payload);
            tx = dbTx;
            atbTxStore.set(String(tx.id), tx);
          }
        } catch (e) {
          console.error('[ATB_TX_LOOKUP_ERR]', e && e.message ? e.message : e);
        }
      }
      if (!tx && typeof pool !== 'undefined' && pool && typeof pool.query === 'function') {
        try {
          const r = await pool.query(
            'SELECT tx_id, user_id, tx_type, amount, ref_key, status, created_at, payload_json FROM atb_wallet_txs WHERE tx_id = $1 LIMIT 1',
            [txId]
          );
          const row = r.rows && r.rows[0];
          if (row) {
            const payload = row.payload_json && typeof row.payload_json === 'object' ? row.payload_json : {};
            tx = Object.assign({
              id: String(row.tx_id),
              type: row.tx_type || 'deposit',
              amount: Number(row.amount || 0),
              userId: String(row.user_id || ''),
              ref: String(row.ref_key || ''),
              status: String(row.status || 'pending'),
              createdAt: Number(row.created_at || Date.now())
            }, payload);
            atbTxStore.set(String(tx.id), tx);
          }
        } catch (e) {
          console.error('[ATB_TX_LOOKUP_ERR]', e && e.message ? e.message : e);
        }
      }
        if (!isAuthorized) {
          await tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ ፈቃድ የለዎትም', show_alert: true });
          return res.sendStatus(200);
        }
        if (!tx || tx.status !== 'pending') {
          await tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'ℹ️ ይህ ጥያቄ ቀድሞ ተወስኗል', show_alert: true });
          return res.sendStatus(200);
        }

        const refKey = normRef(tx.ref);
        const alreadyApprovedInStore = Array.from(atbTxStore.values()).some(
        t => t && t.id !== txId && t.status === 'approved' && normRef(t.ref) === refKey
      );
      let alreadyApprovedInDb = false;
      if (action === 'tx_approve' && refKey && typeof pool !== 'undefined' && pool && typeof pool.query === 'function') {
        try {
          const q = await pool.query("SELECT 1 FROM atb_approved_refs WHERE ref_key = $1 LIMIT 1", [refKey]);
          alreadyApprovedInDb = !!(q && q.rowCount > 0);
        } catch (_) {}
      }
      if (action === 'tx_approve' && refKey && (atbApprovedRefs.has(refKey) || alreadyApprovedInStore || alreadyApprovedInDb)) {
          await tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ ይህ Ref (' + refKey + ') ቀድሞ ጸድቋል', show_alert: true });
        return;
          return res.sendStatus(200);
        }
        // ATB_USER_TX_NOTIFY
        // ATB_IDEMPOTENT_TX_GUARD
      const prevStatus = tx.status;
      if (prevStatus === 'approved' || prevStatus === 'rejected') {
        await tgApi('answerCallbackQuery', {
          callback_query_id: cq.id,
          text: 'ℹ️ ይህ ጥያቄ አስቀድሞ ' + prevStatus + ' ሆኗል።',
          show_alert: false
        });
        return res.sendStatus(200);
      }
        tx.status = action === 'tx_approve' ? 'approved' : 'rejected';
      if (typeof pool !== 'undefined' && pool && typeof pool.query === 'function') {
        pool.query(
          'UPDATE atb_wallet_txs SET status = $1, payload_json = $2, updated_at = NOW() WHERE tx_id = $3',
          [tx.status, JSON.stringify(tx), String(tx.id)]
        ).then(() => { try { if (typeof io !== 'undefined' && io && typeof io.emit === 'function') io.emit('tx_status', { txId: String(tx.id), userId: String(tx.userId || ''), status: tx.status, type: tx.type, amount: Number(tx.amount || 0) }); } catch (_) {} }).catch((e) => console.error('[ATB_TX_STATUS_ERR]', e && e.message ? e.message : e));
      }
        const kindAm = tx.type === 'withdraw' ? 'ወጪ (Withdraw)' : 'ገቢ (Deposit)';
        if (tx.status === 'approved') {
          if (refKey) { atbApprovedRefs.add(refKey); atbUsedRefs.add(refKey); }
          if (typeof pool !== 'undefined' && pool && typeof pool.query === 'function') {
            pool.query(
              "INSERT INTO atb_approved_refs (ref_key, tx_id, user_id, amount) VALUES ($1, $2, $3, $4) ON CONFLICT (ref_key) DO NOTHING",
              [refKey, String(txId || ''), String(tx.userId || ''), Number(tx.amount || 0)]
            ).catch(() => {});
          }
          if (action === 'tx_approve' && tx.type !== 'withdraw') { adjustPlayerBalance(tx.userId, Number(tx.amount || 0)); }
          if (tx.userId && /^\d+$/.test(String(tx.userId))) {
            await tgApi('sendMessage', {
              chat_id: String(tx.userId),
              text: '✅ ጸድቋል! የ' + tx.amount + ' ብር ' + kindAm + ' ጥያቄ #' + tx.id + ' ተቀባይነት አግኝቷል።'
            });
          }
        } else {
          if (action === 'tx_approve' && tx.type === 'withdraw' && !tx.balanceDeducted) { tx.balanceDeducted = true; adjustPlayerBalance(tx.userId, -Math.abs(Number(tx.amount || 0))); }
          if (tx.userId && /^\d+$/.test(String(tx.userId))) {
            await tgApi('sendMessage', {
              chat_id: String(tx.userId),
              text: '❌ ሪጀክት ተደርጓል! የ' + tx.amount + ' ብር ' + kindAm + ' ጥያቄ #' + tx.id + ' አልተቀበለም።'
            });
          }
        }
        /* duplicate adjustPlayerBalance removed */
        // ATB_WD_DEDUCT_FIX
      if (action === 'tx_approve' && tx.type === 'withdraw' && !tx.balanceDeducted) {
        tx.balanceDeducted = true;
        adjustPlayerBalance(tx.userId, -Math.abs(Number(tx.amount || 0)));
      }
      tx.decidedBy = actorId;
        tx.decidedAt = Date.now();
        atbTxStore.set(txId, tx); (typeof persistWalletTx === 'function' ? persistWalletTx : (globalThis.persistWalletTx || (() => {})))(tx);

        const statusLabel = tx.status === 'approved' ? '✅ ጸድቋል (Approved)' : '❌ ተቀባይነት አላገኘም (Rejected)';
        await tgApi('editMessageText', {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: (cq.message.text || '').replace(/📌 ሁኔታ:.*/, `📌 ሁኔታ: ${statusLabel} (by ${actorId})`)
        });
        await tgApi('sendMessage', {
          chat_id: tx.userId,
          text: `${statusLabel}\n${tx.type === 'withdraw' ? 'ወጪ' : 'ገቢ'} #${tx.id} — ${tx.amount} ብር`
        });
        await tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: statusLabel });
        return res.sendStatus(200);
      }
    }

    const msg = update.message;
    if (msg && msg.contact && msg.from && String(msg.contact.user_id || msg.from.id) === String(msg.from.id)) {
      const uid = String(msg.from.id);
      const phone = normalizeEtPhone(msg.contact.phone_number);
      if (phone) userPhonesMap.set(uid, phone);
      if (typeof BOT_TOKEN !== 'undefined' && BOT_TOKEN) {
        fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: msg.chat.id,
            text: `✅ የስልክ ቁጥርዎ (${phone}) ተመዝግቧል። ወደ ሚኒ አፑ ተመልሰው Reload ይበሉ።`,
            reply_markup: { remove_keyboard: true }
          })
        }).catch(() => {});
      }
    }
    if (msg && msg.chat && typeof msg.text === 'string') {
      const chatId = msg.chat.id;
      const text = msg.text.trim();
      if (text.startsWith('/start')) {
        const parts = text.split(/\s+/);
        const startParam = parts[1] || '';
        const refParam = startParam ? `?startapp=${encodeURIComponent(startParam)}` : '';
        const channelClean = REQUIRED_CHANNEL.replace(/^@/, '');
        const welcomeText =
          '🌊 <b>አባይና ጣና ቢንጎ</b>\n\n' +
          'ለመጫወት መጀመሪያ ቻናላችንን ይቀላቀሉ፣ ከዚያ <b>Play Bingo</b> በመጫን Verify ያድርጉና የ<b>20 ብር</b> መግቢያ ቦነስ ያግኙ።';
        await sendTelegramMessage(chatId, welcomeText, {
          inline_keyboard: [
            [{ text: '🎮 Play Bingo', web_app: { url: APP_URL + refParam } }],
            [{ text: '📢 ቻናሉን ይቀላቀሉ (@' + channelClean + ')', url: 'https://t.me/' + channelClean }],
          ],
        });
        // ATB_WEBHOOK_START_CONTACT_KB
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '📱 ምዝገባዎን ለማረጋገጥ ከታች ያለውን Share Contact ይጫኑ::',
          reply_markup: {
            keyboard: [[{ text: '📞 Share Contact', request_contact: true }]],
            resize_keyboard: true,
            one_time_keyboard: true
          }
        }).catch(() => {});
      }
    }
    res.sendStatus(200);
  } catch (_) {
    res.sendStatus(200);
  }
});

app.post('/api/auth/verify-channel', express.json(), async (req, res) => {
  try {
    const rawInit = String(req.headers['x-telegram-init-data'] || (req.body && req.body.initData) || '').trim();
    let parsedUser = null;
    if (rawInit) {
      try {
        const params = new URLSearchParams(rawInit);
        const uStr = params.get('user');
        if (uStr) parsedUser = JSON.parse(uStr);
      } catch (_) {}
    }
    const tgUser = (req.tgUser && req.tgUser.id ? req.tgUser : null) || parsedUser || (req.body && req.body.user) || null;
    const uid = tgUser && tgUser.id ? String(tgUser.id) : '';
    if (!uid) {
      return res.status(401).json({ ok: false, joined: false, reason: 'missing_user', error: 'Missing Telegram user' });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ ok: false, joined: false, reason: 'missing_bot_token', error: 'BOT_TOKEN not configured' });
    }
    const chatId = REQUIRED_CHANNEL.startsWith('@') || REQUIRED_CHANNEL.startsWith('-')
      ? REQUIRED_CHANNEL
      : '@' + REQUIRED_CHANNEL;
    const tgRes = await fetch(
      `https://api.telegram.org/bot${BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${uid}`
    );
    const tgData = await tgRes.json().catch(() => ({}));
    if (!tgData || !tgData.ok) {
      return res.status(502).json({
        ok: false,
        joined: false,
        reason: 'telegram_api_error',
        description: (tgData && tgData.description) || 'getChatMember failed',
        channel: chatId,
      });
    }
    const status = tgData.result ? tgData.result.status : '';
    const joined = ['member', 'administrator', 'creator'].includes(status);
    if (!joined) {
      return res.status(403).json({ ok: false, joined: false, status, channel: chatId });
    }
    if (req.body && req.body.grantBonus) {
      await grantWelcomeBonusIfNeeded(uid);
    }
    return res.json({
      ok: true,
      joined: true,
      status,
      channel: chatId,
      user: {
        id: uid,
        username: tgUser.username ? '@' + tgUser.username : 'id:' + uid,
        fullName: [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ') || 'Player',
      },
    });
  } catch (e) {
    return res.status(500).json({ ok: false, joined: false, reason: 'server_error', error: e.message });
  }
});


app.get('/api/user/phone', (req, res) => {
  const uid = String(req.query.user_id || '').trim();
  if (!uid) return res.status(400).json({ ok: false, error: 'missing user_id' });
  const phone = userPhonesMap.get(uid) || '';
  return res.json({ ok: true, user_id: uid, phone, phone_verified: Boolean(phone) });
});

app.post('/api/user/phone', express.json(), (req, res) => {
  const uid = String((req.body && req.body.user_id) || '').trim();
  const phone = normalizeEtPhone((req.body && req.body.phone) || '');
  if (!uid) return res.status(400).json({ ok: false, error: 'missing user_id' });
  if (phone) userPhonesMap.set(uid, phone);
  return res.json({ ok: true, user_id: uid, phone, phone_verified: Boolean(phone) });
});


// ATB_NO_REFUND_ACTIVE_CARTELA: Leaving after game start forfeits refund; cartela stays eligible for win & balance credit.
app.get('/api/game/rules-policy', (req, res) => {
  res.json({
    ok: true,
    leaveAfterStartNoRefund: true,
    leftPlayerStillWins: true,
    equalSplitOnMultipleWinners: true,
    welcomeBonusETB: 20,
    minDepositETB: 20,
    minWithdrawETB: 200
  });
});



app.post('/api/wallet/contact-prompt', express.json(), async (req, res) => {
  const uid = String((req.body && req.body.user_id) || '').trim();
  // ATB_CONTACT_PROMPT_UPSERT
  const rawUname = String((req.body && req.body.username) || '').trim();
  const normUname = rawUname ? (rawUname.startsWith('@') ? rawUname : '@' + rawUname) : '';
  if (uid && normUname && typeof pool !== 'undefined' && pool && typeof pool.query === 'function') {
    pool.query('UPDATE users SET username = $1 WHERE telegram_id = $2', [normUname, uid]).catch(() => {})
  if (uid && normUname && !/^@?user_\d+$/i.test(normUname)) atbLatestUsernames.set(uid, normUname);;
  }
  // ATB_CONTACT_PROMPT_UNAME_SYNC
  
  if (!uid) return res.status(400).json({ ok: false, error: 'missing user_id' });
  try {
    const r = await tgApi('sendMessage', {
      chat_id: uid,
      text: '📱 ምዝገባዎን ለማረጋገጥ "Share Contact" የሚለውን ይጫኑ::',
      reply_markup: {
        keyboard: [[{ text: '📞 Share Contact', request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true
      }
    });
    return res.json({ ok: true, tg: r });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e && e.message || String(e) });
  }
});

app.post('/api/wallet/request', express.json(), requireTelegramAuth, async (req, res) => {
  const body = req.body || {};
  const type = body.type === 'withdraw' ? 'withdraw' : 'deposit';
  const amount = Number(body.amount || 0);
  const userId = String(req.tgUser.id);
  const username = String(body.username || '').trim();
  const phone = String(body.phone || '').trim();
  const ref = String(body.ref || '').trim();

  if (!Number.isFinite(amount)) return res.status(400).json({ ok: false, error: 'bad amount' });
  if (type === 'deposit' && amount < 20) return res.status(400).json({ ok: false, error: 'min deposit 20 ETB' });
  if (type === 'withdraw' && amount < 200) return res.status(400).json({ ok: false, error: 'min withdraw 200 ETB' });

  // ATB_DUP_REF_GUARD
  const _refNorm = String(ref || '').trim().toUpperCase().replace(/\s+/g, '');
  if (type !== 'withdraw' && _refNorm && (atbUsedRefs.has(_refNorm) || atbApprovedRefs.has(_refNorm))) {
    return res.status(409).json({ ok: false, duplicateRef: true, error: 'ያገለገለ ደረሰኝ ተጠቅመዋል' });
  }
  if (type !== 'withdraw' && _refNorm) atbUsedRefs.add(_refNorm);
  const id = 'TX' + Date.now().toString(36).toUpperCase();
  console.log('[ATB_TX_API] id=', id, 'type=', type, 'amt=', amount, 'uid=', userId, 'staff=', getStaffChatIds());
  const tx = { id, type, amount, userId, username, phone, ref, status: 'pending', createdAt: Date.now() };
  if (type === 'withdraw') {
    try {
      const refused = await wallet.requestWithdraw(tx);
      if (refused) return res.status(400).json({ ok: false, error: refused });
    } catch (e) {
      console.error('[WITHDRAW]', e.message);
      return res.status(503).json({ ok: false, error: 'db error' });
    }
    atbTxStore.set(id, tx);
  } else {
    atbTxStore.set(id, tx);
    persistWalletTx(tx);
  }
  // ATB_TX_DIAG_LOG
  console.log('[ATB_TX] created', tx.id, 'type=', tx.type, 'amt=', tx.amount, 'uid=', tx.userId, 'staffCount=', getStaffChatIds().length);
  Promise.resolve(notifyStaffTx(tx)).then(r => console.log('[ATB_TX_TG] sent', tx.id, JSON.stringify(r))).catch(e => console.error('[ATB_TX_TG] err', tx.id, e && e.message || e));
  return res.json({ ok: true, tx });
});

app.get('/api/wallet/tx', (req, res) => {
  const id = String(req.query.id || '').trim();
  if (!id || !atbTxStore.has(id)) return res.status(404).json({ ok: false, error: 'not found' });
  return res.json({ ok: true, tx: atbTxStore.get(id) });
});


app.get('/api/wallet/balance', requireTelegramAuth, async (req, res) => {
  try {
    const uid = String(req.tgUser.id);
    res.json({ ok: true, user_id: uid, ...(await wallet.get(uid)) });
  } catch (e) {
    console.error('[ATB_BAL]', e.message);
    res.status(503).json({ ok: false, error: 'db error' });
  }
});

app.post('/api/admin/adjust', express.json(), async (req, res) => {
  const key = process.env.ADMIN_KEY;
  if (!key || req.headers['x-admin-key'] !== key) return res.status(401).json({ ok: false });
  const uid = String(req.body.user_id || '').trim();
  const amount = Number(req.body.amount);
  if (!/^\d+$/.test(uid) || !Number.isFinite(amount) || !amount) return res.status(400).json({ ok: false, error: 'bad input' });
  try { res.json({ ok: true, ...(await wallet.adjust(uid, amount, String(req.body.note || ''))) }); }
  catch (e) { res.status(503).json({ ok: false, error: e.message }); }
});

app.get('/api/wallet/history', async (req, res) => {
  const uid = String(req.query.user_id || '').trim();
  const byId = new Map();

  if (typeof atbTxStore !== 'undefined' && atbTxStore && typeof atbTxStore.values === 'function') {
    for (const tx of atbTxStore.values()) {
      if (!tx || !tx.id) continue;
      if (!uid || String(tx.userId || tx.user_id || '') === uid) {
        byId.set(String(tx.id), tx);
      }
    }
  }

  if (typeof pool !== 'undefined' && pool && typeof pool.query === 'function') {
    try {
      const q = uid
        ? await pool.query(
            'SELECT tx_id, user_id, tx_type, amount, ref_key, status, created_at, payload_json FROM atb_wallet_txs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 40',
            [uid]
          )
        : await pool.query(
            'SELECT tx_id, user_id, tx_type, amount, ref_key, status, created_at, payload_json FROM atb_wallet_txs ORDER BY created_at DESC LIMIT 40'
          );
      for (const row of (q.rows || [])) {
        const id = String(row.tx_id || '');
        if (!id) continue;
        const payload = row.payload_json && typeof row.payload_json === 'object' ? row.payload_json : {};
        const tx = Object.assign(
          {
            id,
            type: row.tx_type || 'deposit',
            amount: Number(row.amount || 0),
            userId: String(row.user_id || ''),
            ref: String(row.ref_key || ''),
            status: String(row.status || 'pending'),
            createdAt: Number(row.created_at || Date.now())
          },
          payload
        );
        if (!byId.has(id)) {
          byId.set(id, tx);
        }
      }
    } catch (_) {}
  }

  const list = Array.from(byId.values()).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  return res.json({ ok: true, items: list.slice(0, 40) });
});

// ATB_PLAYER_FULL_HISTORY
const atbGameHistoryStore = new Map();
function recordPlayerGameHistory(userId, entry) {
  const uid = String(userId || '').trim();
  if (!uid || !entry) return;
  const list = atbGameHistoryStore.get(uid) || [];
  list.unshift({
    id: entry.id || ('GM' + Date.now().toString(36).toUpperCase()),
    roomId: entry.roomId || entry.roundId || '',
    stake: Number(entry.stake || 0),
    cardsCount: Number(entry.cardsCount || 0),
    result: entry.result || 'played',
    payout: Number(entry.payout || 0),
    playedAt: entry.playedAt || Date.now()
  });
  atbGameHistoryStore.set(uid, list.slice(0, 100));
}

app.post('/api/player/game-history', (req, res) => {
  const b = req.body || {};
  const uid = String(b.user_id || b.userId || '').trim();
  if (!uid) return res.status(400).json({ ok: false, error: 'missing user_id' });
  recordPlayerGameHistory(uid, b);
  return res.json({ ok: true });
});

app.get('/api/player/full-history', (req, res) => {
  const uid = String(req.query.user_id || '').trim();
  const phone = String(req.query.phone || '').trim();
  const txList = [];
  if (typeof atbTxStore !== 'undefined' && atbTxStore && typeof atbTxStore.values === 'function') {
    for (const tx of atbTxStore.values()) {
      const matchUid = uid && String(tx.userId || '') === uid;
      const matchPhone = phone && String(tx.phone || '') === phone;
      if ((!uid && !phone) || matchUid || matchPhone) txList.push(tx);
    }
  }
  txList.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

  const deposits = txList.filter(t => t.type !== 'withdraw');
  const withdrawals = txList.filter(t => t.type === 'withdraw');
  const games = uid ? (atbGameHistoryStore.get(uid) || []) : [];

  const totalApprovedDeposit = deposits
    .filter(t => t.status === 'approved')
    .reduce((s, t) => s + Number(t.amount || 0), 0);
  const totalApprovedWithdraw = withdrawals
    .filter(t => t.status === 'approved')
    .reduce((s, t) => s + Number(t.amount || 0), 0);
  const totalGamePayout = games.reduce((s, g) => s + Number(g.payout || 0), 0);

  return res.json({
    ok: true,
    user_id: uid,
    summary: {
      depositsCount: deposits.length,
      withdrawalsCount: withdrawals.length,
      gamesCount: games.length,
      totalApprovedDeposit: Number(totalApprovedDeposit.toFixed(2)),
      totalApprovedWithdraw: Number(totalApprovedWithdraw.toFixed(2)),
      totalGamePayout: Number(totalGamePayout.toFixed(2))
    },
    deposits: deposits.slice(0, 50),
    withdrawals: withdrawals.slice(0, 50),
    games: games.slice(0, 50)
  });
});


// ATB_ADMIN_AUDIT_ENDPOINT
app.get('/api/admin/audit', (req, res) => {
  const key = String(req.headers['x-admin-key'] || req.query.admin_key || '').trim();
  const expected = String(process.env.ADMIN_KEY || '').trim();
  if (!expected || key !== expected) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  const filterUid = String(req.query.user_id || '').trim();
  const filterPhone = String(req.query.phone || '').trim();
  const refCounts = new Map();
  const byPlayer = new Map();

  const ensurePlayer = (uid, phone = '', username = '') => {
    const k = String(uid || phone || 'unknown');
    if (!byPlayer.has(k)) {
      byPlayer.set(k, {
        userId: String(uid || ''),
        phone: String(phone || ''),
        username: String(username || ''),
        depositsApproved: 0,
        withdrawalsApproved: 0,
        withdrawalsPending: 0,
        withdrawalsRejected: 0,
        gamesPlayed: 0,
        gameStake: 0,
        gamePayout: 0,
        deltaInMemory: Number((typeof atbBalanceDelta !== 'undefined' && atbBalanceDelta.get(String(uid)) ) || 0),
        flags: [],
        txs: [],
        games: []
      });
    }
    const p = byPlayer.get(k);
    if (phone && !p.phone) p.phone = String(phone);
    if (username && (!p.username || /^@?user_\d+$/i.test(p.username) || /^id:\d+$/i.test(p.username))) p.username = String(username);
    return p;
  };

  if (typeof atbTxStore !== 'undefined' && atbTxStore && typeof atbTxStore.values === 'function') {
    for (const tx of atbTxStore.values()) {
      const p = ensurePlayer(tx.userId, tx.phone, tx.username);
      p.txs.push(tx);
      const amt = Number(tx.amount || 0);
      const refKey = String(tx.ref || '').trim().toUpperCase().replace(/\s+/g, '');

      if (tx.type === 'withdraw') {
        if (tx.status === 'approved') p.withdrawalsApproved += amt;
        else if (tx.status === 'rejected') p.withdrawalsRejected += amt;
        else p.withdrawalsPending += amt;
      } else {
        if (tx.status === 'approved') {
          p.depositsApproved += amt;
          if (refKey) {
            const c = (refCounts.get(refKey) || 0) + 1;
            refCounts.set(refKey, c);
            if (c > 1) p.flags.push('DUPLICATE_APPROVED_REF:' + refKey);
          }
        }
      }
    }
  }

  if (typeof atbGameHistoryStore !== 'undefined' && atbGameHistoryStore && typeof atbGameHistoryStore.entries === 'function') {
    for (const [uid, list] of atbGameHistoryStore.entries()) {
      const p = ensurePlayer(uid);
      p.games = Array.isArray(list) ? list : [];
      p.gamesPlayed = p.games.length;
      for (const g of p.games) {
        p.gameStake += Number(g.stake || 0);
        p.gamePayout += Number(g.payout || 0);
      }
    }
  }

  const players = [];
  for (const p of byPlayer.values()) {
    const expectedNet = Number((p.depositsApproved - p.withdrawalsApproved - p.gameStake + p.gamePayout).toFixed(2));
    p.expectedNet = expectedNet;
    if (typeof atbRefundedTxIds !== 'undefined' && atbRefundedTxIds && p.withdrawalsRejected > 0) {
      const refundedCount = p.txs.filter(t => t.type === 'withdraw' && t.status === 'rejected' && atbRefundedTxIds.has(t.id)).length;
      if (refundedCount === 0) p.flags.push('REJECTED_WITHDRAW_CHECK_REFUND');
    }
    const matchUid = !filterUid || p.userId === filterUid;
    const matchPhone = !filterPhone || p.phone === filterPhone;
    if (matchUid && matchPhone) players.push(p);
  }

  return res.json({
    ok: true,
    checkedAt: new Date().toISOString(),
    flaggedPlayers: players.filter(p => p.flags.length > 0).length,
    players
  });
});

server.listen(PORT, () => {
  console.log(`አባይና ጣና ቢንጎ ሰርቨር በ http://localhost:${PORT} ላይ ጀምሯል`);
});

async function handleAuditTelegramUpdate(update) {
  const msg = update && update.message ? update.message : null;
  if (!msg || !msg.text) return;
  const chatId = msg.chat && msg.chat.id ? String(msg.chat.id) : '';
  const senderId = msg.from && msg.from.id ? String(msg.from.id) : '';
  const allowed = getStaffChatIds();
  if (allowed.length && !allowed.includes(chatId) && !allowed.includes(senderId)) {
    if (typeof tgApi === 'function') {
      await tgApi('sendMessage', { chat_id: chatId, text: '⛔ /audit ለአድሚን ብቻ ነው።' });
    }
    return;
  }

  const parts = msg.text.trim().split(/\s+/);
  const target = parts[1] || 'all';
  const baseUrl = 'http://127.0.0.1:' + (process.env.PORT || 10000);
  const adminKey = process.env.ADMIN_KEY || '';
  const url = baseUrl + '/api/admin/audit?user_id=' + encodeURIComponent(target) + (adminKey ? '&admin_key=' + encodeURIComponent(adminKey) : '');

  let summary = '';
  try {
    const r = await fetch(url);
    const data = await r.json();
    summary = JSON.stringify(data, null, 2).slice(0, 3500);
  } catch (e) {
    summary = 'Audit fetch error: ' + (e && e.message ? e.message : e);
  }

  const text = '📊 Audit (' + target + ')\n' + summary;
  if (typeof tgApi === 'function') {
    await tgApi('sendMessage', { chat_id: chatId, text });
  } else if (process.env.BOT_TOKEN) {
    await fetch('https://api.telegram.org/bot' + process.env.BOT_TOKEN + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text })
    });
  }
}


// ATB_DUP_REF_ALERT
async function notifyAdminDuplicateRef(tx, existingTx) {
  try {
    const refVal = String((tx && tx.ref) || '').trim();
    if (!refVal) return;
    const text =
      '⚠️ የተደጋገመ Ref ሙከራ!\n' +
      'Ref: ' + refVal + '\n' +
      'አዲስ ጥያቄ: #' + (tx.id || '') + ' (' + (tx.amount || 0) + ' ብር)\n' +
      'ተጠቃሚ: ' + (tx.username || '') + ' (ID: ' + (tx.userId || '') + ')\n' +
      'ቀደም ያለው: #' + ((existingTx && existingTx.id) || 'N/A');
    if (typeof tgApi === 'function') {
      const ids = getStaffChatIds();
      for (const id of ids) {
        await tgApi('sendMessage', { chat_id: id, text });
      }
    }
  } catch (_) {}
}
