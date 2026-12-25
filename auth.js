const crypto = require('crypto');

const BOT_TOKEN = process.env.BOT_TOKEN;
const MAX_AUTH_AGE_SEC = 86400;

function verifyTelegramInitData(initDataRaw) {
  if (!initDataRaw || !BOT_TOKEN) return null;

  const params = new URLSearchParams(initDataRaw);
  const hash = params.get('hash');
  if (!hash) return null;

  const authDate = Number(params.get('auth_date') || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || nowSec - authDate > MAX_AUTH_AGE_SEC) return null;

  params.delete('hash');
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(BOT_TOKEN)
    .digest();

  const computedHash = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const hashBuf = Buffer.from(hash, 'hex');
  const computedBuf = Buffer.from(computedHash, 'hex');
  if (hashBuf.length !== computedBuf.length) return null;
  if (!crypto.timingSafeEqual(hashBuf, computedBuf)) return null;

  let tgUser = null;
  try {
    tgUser = JSON.parse(params.get('user') || 'null');
  } catch {
    return null;
  }
  if (!tgUser?.id) return null;

  return {
    telegramId: String(tgUser.id),
    username: tgUser.username || null,
    authDate
  };
}

function requireTelegramAuth(req, res, next) {
  const initData =
    req.header('x-telegram-init-data') ||
    req.body?.initData ||
    '';

  const verified = verifyTelegramInitData(initData);
  if (!verified) {
    return res.status(401).json({
      ok: false,
      error: 'INVALID_INIT_DATA',
      message: 'የቴሌግራም ማረጋገጫ አልተሳካም። እባክዎ Mini App-ን በቦቱ በኩል ይክፈቱ።'
    });
  }

  req.tgAuth = verified;
  next();
}

module.exports = { verifyTelegramInitData, requireTelegramAuth };
