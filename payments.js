const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'payments.json');
const DEFAULT_STAFF = 'habtom';

const DATABASE_URL = process.env.DATABASE_URL || '';
const usePg = Boolean(DATABASE_URL);

const pool = usePg
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes('render.com') || DATABASE_URL.includes('sslmode=require')
        ? { rejectUnauthorized: false }
        : false,
    })
  : null;

let memoryCache = { wallets: {}, transactions: [], usedRefs: [] };
let pgReady = false;
let syncQueue = Promise.resolve();

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(
      DB_FILE,
      JSON.stringify({ wallets: {}, transactions: [], usedRefs: [] }, null, 2)
    );
  }
}

function readJsonDb() {
  ensureDb();
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function writeJsonDb(data) {
  ensureDb();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function enqueuePg(fn) {
  if (!usePg) return Promise.resolve();
  syncQueue = syncQueue.then(fn).catch((err) => {
    console.error('[payments-pg] sync error:', err.message);
  });
  return syncQueue;
}

async function initDb() {
  if (!usePg) {
    memoryCache = readJsonDb();
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallets (
      user_id TEXT PRIMARY KEY,
      balance NUMERIC NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      user_id TEXT NOT NULL,
      method TEXT NOT NULL,
      amount NUMERIC NOT NULL,
      reference TEXT,
      staff_name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS used_refs (
      reference TEXT PRIMARY KEY
    );
  `);

  const countRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM transactions');
  if (countRes.rows[0].cnt === 0 && fs.existsSync(DB_FILE)) {
    const localDb = readJsonDb();
    for (const [userId, bal] of Object.entries(localDb.wallets || {})) {
      await pool.query(
        'INSERT INTO wallets (user_id, balance) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING',
        [String(userId), Number(bal) || 0]
      );
    }
    for (const tx of localDb.transactions || []) {
      await pool.query(
        `INSERT INTO transactions (id, type, user_id, method, amount, reference, staff_name, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
        [
          tx.id,
          tx.type,
          String(tx.userId),
          tx.method || 'manual',
          Number(tx.amount) || 0,
          tx.reference || null,
          tx.staffName || DEFAULT_STAFF,
          tx.createdAt || new Date().toISOString(),
        ]
      );
    }
    for (const ref of localDb.usedRefs || []) {
      await pool.query(
        'INSERT INTO used_refs (reference) VALUES ($1) ON CONFLICT (reference) DO NOTHING',
        [String(ref)]
      );
    }
  }

  const walletsRes = await pool.query('SELECT user_id, balance FROM wallets');
  const txRes = await pool.query(
    'SELECT id, type, user_id, method, amount, reference, staff_name, created_at FROM transactions ORDER BY created_at ASC'
  );
  const refsRes = await pool.query('SELECT reference FROM used_refs');

  const wallets = {};
  for (const r of walletsRes.rows) {
    wallets[r.user_id] = Number(r.balance);
  }
  const transactions = txRes.rows.map((r) => ({
    id: r.id,
    type: r.type,
    userId: r.user_id,
    method: r.method,
    amount: Number(r.amount),
    reference: r.reference || null,
    staffName: r.staff_name || DEFAULT_STAFF,
    createdAt: new Date(r.created_at).toISOString(),
  }));
  const usedRefs = refsRes.rows.map((r) => r.reference);

  memoryCache = { wallets, transactions, usedRefs };
  writeJsonDb(memoryCache);
  pgReady = true;
}

if (usePg) {
  initDb().catch((err) => {
    console.error('[payments-pg] init failed, using local cache:', err.message);
    memoryCache = readJsonDb();
  });
} else {
  memoryCache = readJsonDb();
}

function readDb() {
  if (!usePg) return readJsonDb();
  return memoryCache;
}

function persistTxToPg(userId, newBalance, tx, cleanRef) {
  if (!usePg) return;
  enqueuePg(async () => {
    if (!pgReady) await initDb();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO wallets (user_id, balance) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET balance = EXCLUDED.balance`,
        [userId, newBalance]
      );
      await client.query(
        `INSERT INTO transactions (id, type, user_id, method, amount, reference, staff_name, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
        [tx.id, tx.type, tx.userId, tx.method, tx.amount, tx.reference, tx.staffName, tx.createdAt]
      );
      if (cleanRef) {
        await client.query(
          'INSERT INTO used_refs (reference) VALUES ($1) ON CONFLICT (reference) DO NOTHING',
          [cleanRef]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });
}

function recordDeposit({ userId, method, amount, reference, staffName = DEFAULT_STAFF }) {
  const numAmount = Number(amount);
  if (!userId || !Number.isFinite(numAmount) || numAmount <= 0) {
    throw new Error('Invalid deposit payload');
  }
  const db = readDb();
  const cleanRef = String(reference || '').trim();
  if (cleanRef && db.usedRefs.includes(cleanRef)) {
    throw new Error('Duplicate reference');
  }
  const uid = String(userId);
  const current = Number(db.wallets[uid] || 0);
  const newBalance = current + numAmount;
  db.wallets[uid] = newBalance;
  if (cleanRef) db.usedRefs.push(cleanRef);

  const tx = {
    id: `DEP-${Date.now()}`,
    type: 'deposit',
    userId: uid,
    method: method || 'manual',
    amount: numAmount,
    reference: cleanRef || null,
    staffName: String(staffName || DEFAULT_STAFF).trim() || DEFAULT_STAFF,
    createdAt: new Date().toISOString(),
  };
  db.transactions.push(tx);
  writeJsonDb(db);
  persistTxToPg(uid, newBalance, tx, cleanRef || null);
  return { balance: newBalance, tx };
}

function recordWithdrawal({ userId, method, amount, reference, staffName = DEFAULT_STAFF }) {
  const numAmount = Number(amount);
  if (!userId || !Number.isFinite(numAmount) || numAmount <= 0) {
    throw new Error('Invalid withdrawal payload');
  }
  const db = readDb();
  const uid = String(userId);
  // ATB_WD_CACHE_SYNC
    const cacheBal = (typeof memoryCache !== 'undefined' && memoryCache && memoryCache.wallets)
      ? Number(memoryCache.wallets[uid] || 0)
      : 0;
    const current = Math.max(Number(db.wallets[uid] || 0), cacheBal);
    if (current < numAmount) {
      throw new Error('Insufficient balance');
    }
    db.wallets[uid] = current;
  const cleanRef = String(reference || '').trim();
  if (cleanRef && !db.usedRefs.includes(cleanRef)) db.usedRefs.push(cleanRef);

  const newBalance = current - numAmount;
  db.wallets[uid] = newBalance;

  const tx = {
    id: `WDR-${Date.now()}`,
    type: 'withdrawal',
    userId: uid,
    method: method || 'manual',
    amount: numAmount,
    reference: cleanRef || null,
    staffName: String(staffName || DEFAULT_STAFF).trim() || DEFAULT_STAFF,
    createdAt: new Date().toISOString(),
  };
  db.transactions.push(tx);
  writeJsonDb(db);
  persistTxToPg(uid, newBalance, tx, cleanRef || null);
  return { balance: newBalance, tx };
}

function getStaffReport(datePrefix = '') {
  const db = readDb();
  const report = {};
  for (const tx of db.transactions) {
    if (datePrefix && !String(tx.createdAt || '').startsWith(datePrefix)) continue;
    const staff = tx.staffName || DEFAULT_STAFF;
    if (!report[staff]) {
      report[staff] = { staffName: staff, deposit: 0, withdrawal: 0, net: 0, count: 0 };
    }
    if (tx.type === 'deposit') report[staff].deposit += Number(tx.amount) || 0;
    if (tx.type === 'withdrawal') report[staff].withdrawal += Number(tx.amount) || 0;
    report[staff].net = report[staff].deposit - report[staff].withdrawal;
    report[staff].count += 1;
  }
  return Object.values(report);
}

module.exports = { recordDeposit, recordWithdrawal, getStaffReport, readDb, initDb };
