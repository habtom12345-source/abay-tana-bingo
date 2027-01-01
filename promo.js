// Bonuses claimed in the bot: /gift (Genna, once) and /bonus (50 birr, once a day while the owner has it open)
const GIFT = { amount: 100, ends: Date.parse('2027-01-08T00:00:00+03:00') }; // until the end of Genna
const DAILY = 50;
const addisDay = (now) => new Date(now + 3 * 3600e3).toISOString().slice(0, 10);
const addisTime = (ms) => new Date(ms + 3 * 3600e3).toISOString().slice(11, 16);

module.exports = function createPromo(pool, getOwnerId) {
  const ready = pool ? pool.query(`CREATE TABLE IF NOT EXISTS atb_settings (key TEXT PRIMARY KEY, value BIGINT NOT NULL)`)
    : Promise.reject(new Error('no database'));
  ready.catch((e) => console.error('[PROMO_INIT]', e.message));

  // the ledger's unique ref is what stops a second claim
  async function give(ref, uid, kind, amount) {
    const r = await pool.query('INSERT INTO atb_ledger (ref, user_id, kind, amount) VALUES ($1,$2,$3,$4) ON CONFLICT (ref) DO NOTHING',
      [ref, uid, kind, amount]);
    return r.rowCount === 1;
  }
  async function openUntil() {
    const r = await pool.query("SELECT value FROM atb_settings WHERE key = 'bonus50_until'");
    return r.rows.length ? Number(r.rows[0].value) : 0;
  }
  const RULE = '\nℹ️ ቦነሱን ለማውጣት ቢያንስ አንድ የጸደቀ ገቢ ያስፈልጋል፤ ቦነሱም በጨዋታ ላይ መዋል አለበት።';

  return async function command(cmd, args, uid, now = Date.now()) {
    await ready;
    if (cmd === '/gift') {
      if (now >= GIFT.ends) return '🎄 የገና ስጦታ ጊዜው አብቅቷል።';
      return (await give(`gift:genna2019:${uid}`, uid, 'gift', GIFT.amount))
        ? `🎄 መልካም ገና! ${GIFT.amount} ብር ስጦታ ተጨምሯል።` + RULE
        : '🎄 የገና ስጦታዎን ቀድመው ወስደዋል።';
    }
    if (cmd === '/bonus') {
      if (now >= await openUntil()) return '⏳ የ50 ብር ቦነስ አሁን ዝግ ነው።';
      return (await give(`bonus50:${addisDay(now)}:${uid}`, uid, 'bonus', DAILY))
        ? `🎁 ${DAILY} ብር ቦነስ ተጨምሯል።` + RULE
        : '🎁 የዛሬውን ቦነስ ቀድመው ወስደዋል።';
    }
    // /bonus50 on 2 | /bonus50 off
    if (uid !== getOwnerId()) return '⛔ ይህ ትዕዛዝ ለባለቤቱ ብቻ ነው።';
    const hours = args[0] === 'on' ? Number(args[1] || 1) : args[0] === 'off' ? 0 : NaN;
    if (!(hours >= 0 && hours <= 24)) return 'አጠቃቀም: /bonus50 on 2  (ለ2 ሰዓት)  ወይም  /bonus50 off';
    const until = hours ? now + Math.round(hours * 3600e3) : 0;
    await pool.query("INSERT INTO atb_settings (key, value) VALUES ('bonus50_until', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [until]);
    return hours ? `✅ የ50 ብር ቦነስ እስከ ${addisTime(until)} ድረስ በርቷል።` : '🔒 የ50 ብር ቦነስ ተዘግቷል።';
  };
};
