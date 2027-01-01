// Server-side wallet: the database is the only source of balances.
const WELCOME = 20;

module.exports = function createWallet(pool) {
  const ready = pool ? pool.query(`CREATE TABLE IF NOT EXISTS atb_ledger (
      ref TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
      amount NUMERIC NOT NULL, round_id TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS atb_rounds (round_id TEXT PRIMARY KEY, settled_at TIMESTAMPTZ DEFAULT NOW())`)
    : Promise.reject(new Error('DATABASE_URL missing'));
  ready.catch((e) => console.error('[WALLET_INIT]', e.message));

  // approved deposits - approved withdrawals + game ledger; `available` also holds back pending withdrawals
  async function read(db, uid) {
    const r = await db.query(`SELECT
      (SELECT COALESCE(SUM(CASE WHEN tx_type = 'withdraw' THEN -amount ELSE amount END), 0) FROM atb_wallet_txs WHERE user_id = $1 AND status = 'approved') AS txs,
      (SELECT COALESCE(SUM(amount), 0) FROM atb_wallet_txs WHERE user_id = $1 AND status = 'pending' AND tx_type = 'withdraw') AS held,
      (SELECT COALESCE(SUM(amount), 0) FROM atb_ledger WHERE user_id = $1) AS game`, [uid]);
    const row = r.rows[0];
    const balance = Number((WELCOME + Number(row.txs) + Number(row.game)).toFixed(2));
    return { balance, available: Number((balance - Number(row.held)).toFixed(2)) };
  }

  // one money operation at a time per user
  async function locked(uid, fn) {
    await ready;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [uid]);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  const add = (db, ref, uid, kind, amount, roundId) => db.query(
    'INSERT INTO atb_ledger (ref, user_id, kind, amount, round_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (ref) DO NOTHING',
    [ref, uid, kind, amount, roundId]);

  return {
    async get(uid) { await ready; return read(pool, uid); },

    charge: (uid, amount, roundId, ref) => locked(uid, async (c) => {
      if ((await read(c, uid)).available < amount) return false;
      await add(c, ref, uid, 'stake', -amount, roundId);
      return true;
    }),

    // wins: [{ uid, amount, cardNum }]
    async settle(roundId, wins) {
      await ready;
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const first = await c.query('INSERT INTO atb_rounds (round_id) VALUES ($1) ON CONFLICT DO NOTHING', [roundId]);
        if (first.rowCount) for (const w of wins) await add(c, `win:${roundId}:${w.cardNum}`, w.uid, 'win', w.amount, roundId);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },

    // round did not start: return its stakes now
    async cancelRound(roundId) {
      await ready;
      await pool.query(`INSERT INTO atb_ledger (ref, user_id, kind, amount, round_id)
        SELECT 'refund:' || ref, user_id, 'refund', -amount, round_id FROM atb_ledger
        WHERE kind = 'stake' AND round_id = $1 ON CONFLICT (ref) DO NOTHING`, [roundId]);
    },

    // a restart in mid-round leaves stakes with no result: give them back
    async refundAbandoned() {
      await ready;
      await pool.query(`INSERT INTO atb_ledger (ref, user_id, kind, amount, round_id)
        SELECT 'refund:' || ref, user_id, 'refund', -amount, round_id FROM atb_ledger l
        WHERE kind = 'stake' AND created_at < NOW() - INTERVAL '10 minutes'
          AND NOT EXISTS (SELECT 1 FROM atb_rounds r WHERE r.round_id = l.round_id)
        ON CONFLICT (ref) DO NOTHING`);
    },

    // returns why a withdrawal is refused, or '' when it was recorded
    requestWithdraw: (tx) => locked(tx.userId, async (c) => {
      const { available } = await read(c, tx.userId);
      if (available < tx.amount) return 'በቂ ባላንስ የለም';
      // bot bonuses cannot be cashed out directly: a real deposit, and the bonus must be played
      const r = await c.query(`SELECT
        (SELECT COALESCE(SUM(amount), 0) FROM atb_ledger WHERE user_id = $1 AND kind IN ('gift','bonus')) AS bonus,
        (SELECT COALESCE(-SUM(amount), 0) FROM atb_ledger WHERE user_id = $1 AND kind IN ('stake','refund')) AS played,
        (SELECT COUNT(*) FROM atb_wallet_txs WHERE user_id = $1 AND tx_type = 'deposit' AND status = 'approved') AS deposits`, [tx.userId]);
      const bonus = Number(r.rows[0].bonus);
      if (bonus > 0) {
        if (!Number(r.rows[0].deposits)) return 'ቦነስ ለማውጣት መጀመሪያ አንድ ገቢ ያድርጉ';
        const locked = Math.max(0, bonus - Number(r.rows[0].played));
        if (available - locked < tx.amount) return 'ቦነሱ መጀመሪያ በጨዋታ ላይ መዋል አለበት';
      }
      await c.query(
        "INSERT INTO atb_wallet_txs (tx_id, user_id, tx_type, amount, status, created_at, payload_json) VALUES ($1,$2,'withdraw',$3,'pending',$4,$5::jsonb)",
        [tx.id, tx.userId, tx.amount, tx.createdAt, JSON.stringify(tx)]);
      return '';
    }),

    async adjust(uid, amount, note) {
      await ready;
      await add(pool, `adjust:${uid}:${Date.now()}`, uid, 'adjust', amount, note);
      return read(pool, uid);
    }
  };
};
