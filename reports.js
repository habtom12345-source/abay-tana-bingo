// Owner's daily report (/report) and announcements to players (/announce, /mute, /unmute)
const addisDay = (now) => new Date(now + 3 * 3600e3).toISOString().slice(0, 10);
const money = (n) => Number(Number(n || 0).toFixed(2)) + ' ብር';

module.exports = function createReports(pool, send, pause = 60) {
  const ready = pool
    ? pool.query('CREATE TABLE IF NOT EXISTS atb_bot_users (user_id TEXT PRIMARY KEY, muted BOOLEAN NOT NULL DEFAULT FALSE)')
    : Promise.reject(new Error('no database'));
  ready.catch((e) => console.error('[REPORTS_INIT]', e.message));

  async function remember(uid) {
    await ready;
    await pool.query('INSERT INTO atb_bot_users (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [uid]);
  }

  async function mute(uid, muted) {
    await remember(uid);
    await pool.query('UPDATE atb_bot_users SET muted = $2 WHERE user_id = $1', [uid, muted]);
    return muted ? '🔕 ማስታወቂያ አይላክልዎትም። ለመመለስ /unmute' : '🔔 ማስታወቂያ ይላክልዎታል።';
  }

  async function report(day = addisDay(Date.now())) {
    await ready;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) return 'አጠቃቀም: /report  ወይም  /report 2027-01-02';
    const onDay = (col) => `(${col} AT TIME ZONE 'Africa/Addis_Ababa')::date = $1::date`;
    const txs = (await pool.query(`SELECT tx_type AS kind, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total
      FROM atb_wallet_txs WHERE status = 'approved' AND ${onDay('updated_at')} GROUP BY tx_type`, [day])).rows;
    const game = (await pool.query(`SELECT kind, COUNT(DISTINCT user_id) AS n, COALESCE(SUM(amount), 0) AS total
      FROM atb_ledger WHERE ${onDay('created_at')} GROUP BY kind`, [day])).rows;
    const pending = (await pool.query("SELECT COUNT(*) AS n FROM atb_wallet_txs WHERE status = 'pending'", [])).rows[0].n;
    const tx = (t) => txs.find((r) => r.kind === t) || { n: 0, total: 0 };
    const g = (k) => game.find((r) => r.kind === k) || { n: 0, total: 0 };
    const stakes = -Number(g('stake').total) - Number(g('refund').total);
    const wins = Number(g('win').total);
    return [
      '📊 ሪፖርት ' + day,
      `⬇️ ገቢ: ${money(tx('deposit').total)} (${tx('deposit').n})`,
      `⬆️ ወጪ: ${money(tx('withdraw').total)} (${tx('withdraw').n})`,
      `🎮 መደብ: ${money(stakes)} (ተጫዋች ${g('stake').n})`,
      `🏆 ሽልማት: ${money(wins)}`,
      `🏠 የቤት ድርሻ (መደብ − ሽልማት): ${money(stakes - wins)}`,
      `🎁 ቦነስ: ${money(Number(g('gift').total) + Number(g('bonus').total))}`,
      `🛠 ማስተካከያ: ${money(g('adjust').total)}`,
      `⏳ በመጠባበቅ ላይ ያሉ ጥያቄዎች: ${pending}`
    ].join('\n');
  }

  let sending = false;
  // one message at a time, to stay inside Telegram's rate limit
  async function broadcast(text) {
    await ready;
    if (sending) return null;
    sending = true;
    try {
      const r = await pool.query(`SELECT u.user_id FROM (
          SELECT user_id FROM atb_bot_users UNION SELECT user_id FROM atb_wallet_txs UNION SELECT user_id FROM atb_ledger) u
        LEFT JOIN atb_bot_users m ON m.user_id = u.user_id
        WHERE COALESCE(m.muted, FALSE) = FALSE AND u.user_id ~ '^[0-9]+$'`, []);
      let sent = 0;
      for (const row of r.rows) {
        const res = await send(row.user_id, text + '\n\n🔕 /mute').catch(() => null);
        if (res && res.ok) sent += 1;
        await new Promise((done) => setTimeout(done, pause));
      }
      return { sent, total: r.rows.length };
    } finally {
      sending = false;
    }
  }

  return { remember, mute, report, broadcast };
};
