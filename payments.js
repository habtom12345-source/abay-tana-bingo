const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'payments.json');
const DEFAULT_STAFF = 'habtom';

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(
      DB_FILE,
      JSON.stringify({ wallets: {}, transactions: [], usedRefs: [] }, null, 2)
    );
  }
}

function readDb() {
  ensureDb();
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function writeDb(data) {
  ensureDb();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function recordDeposit({ userId, method, amount, reference, staffName = DEFAULT_STAFF }) {
  const db = readDb();
  const numAmount = Number(amount);
  if (!userId || !numAmount || numAmount <= 0) throw new Error('Invalid userId or amount');

  const cleanRef = String(reference || '').trim();
  if (cleanRef && db.usedRefs.includes(cleanRef)) throw new Error('Duplicate reference');

  db.wallets[userId] = (db.wallets[userId] || 0) + numAmount;
  if (cleanRef) db.usedRefs.push(cleanRef);

  const tx = {
    id: `DEP-${Date.now()}`,
    type: 'deposit',
    userId: String(userId),
    method: method || 'manual',
    amount: numAmount,
    reference: cleanRef || null,
    staffName: String(staffName || DEFAULT_STAFF).trim(),
    createdAt: new Date().toISOString()
  };
  db.transactions.push(tx);
  writeDb(db);
  return { balance: db.wallets[userId], tx };
}

function recordWithdrawal({ userId, method, amount, reference, staffName = DEFAULT_STAFF }) {
  const db = readDb();
  const numAmount = Number(amount);
  const currentBalance = db.wallets[userId] || 0;
  if (!userId || !numAmount || numAmount <= 0) throw new Error('Invalid userId or amount');
  if (currentBalance < numAmount) throw new Error('Insufficient balance');

  db.wallets[userId] = currentBalance - numAmount;
  const cleanRef = String(reference || '').trim();
  if (cleanRef && !db.usedRefs.includes(cleanRef)) db.usedRefs.push(cleanRef);

  const tx = {
    id: `WDR-${Date.now()}`,
    type: 'withdrawal',
    userId: String(userId),
    method: method || 'manual',
    amount: numAmount,
    reference: cleanRef || null,
    staffName: String(staffName || DEFAULT_STAFF).trim(),
    createdAt: new Date().toISOString()
  };
  db.transactions.push(tx);
  writeDb(db);
  return { balance: db.wallets[userId], tx };
}

function getStaffReport(datePrefix = '') {
  const db = readDb();
  const report = {};

  for (const tx of db.transactions) {
    if (datePrefix && !tx.createdAt.startsWith(datePrefix)) continue;
    const staff = tx.staffName || DEFAULT_STAFF;
    if (!report[staff]) {
      report[staff] = { staffName: staff, deposit: 0, withdrawal: 0, net: 0, count: 0 };
    }
    if (tx.type === 'deposit') report[staff].deposit += tx.amount;
    if (tx.type === 'withdrawal') report[staff].withdrawal += tx.amount;
    report[staff].net = report[staff].deposit - report[staff].withdrawal;
    report[staff].count += 1;
  }

  return Object.values(report);
}

module.exports = { recordDeposit, recordWithdrawal, getStaffReport, readDb };
