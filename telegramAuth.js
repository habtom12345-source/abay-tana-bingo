const crypto = require('crypto');

function verifyInitData(initData, botToken) {
  if (!initData || !botToken) return { ok: false, reason: 'missing_init_data' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { ok: false, reason: 'missing_hash' };

  const entries = [];
  for (const [key, value] of params.entries()) {
    if (key !== 'hash') entries.push(`${key}=${value}`);
  }
  entries.sort();
  const dataCheckString = entries.join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(botToken)
    .digest();
  const computedHash = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  if (computedHash !== hash) {
    return { ok: false, reason: 'invalid_hash' };
  }

  const authDate = Number(params.get('auth_date') || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (authDate && nowSec - authDate > 86400) {
    return { ok: false, reason: 'expired_init_data' };
  }

  let user = null;
  const userRaw = params.get('user');
  if (userRaw) {
    try {
      user = JSON.parse(userRaw);
    } catch (_) {}
  }

  return { ok: true, user };
}

function requireAdminKey(req, res, next) {
  const expected = process.env.ADMIN_KEY;
  if (!expected) return next(); // ገና ካልተዋቀረ አይዘጋም

  const provided =
    req.headers['x-admin-key'] ||
    req.headers['authorization']?.replace(/^Bearer\s+/i, '') ||
    req.query.adminKey;

  if (provided !== expected) {
    return res.status(401).json({ ok: false, error: 'Unauthorized admin access' });
  }
  return next();
}

function optionalTelegramAuth(req, res, next) {
  const botToken = process.env.BOT_TOKEN;
  const initData = req.headers['x-telegram-init-data'] || req.body?.initData;

  if (!botToken) {
    req.tgUser = null;
    return next();
  }

  const check = verifyInitData(initData, botToken);
  if (!check.ok) {
    return res.status(401).json({ ok: false, error: 'Invalid Telegram initData', reason: check.reason });
  }

  req.tgUser = check.user;
  if (check.user?.id && req.body && !req.body.userId) {
    req.body.userId = String(check.user.id);
  }
  return next();
}

module.exports = { verifyInitData, requireAdminKey, optionalTelegramAuth };

function requireTelegramAuth(req, res, next) {
  const botToken = process.env.BOT_TOKEN;
  const initData = req.headers['x-telegram-init-data'] || req.body?.initData;

  if (!botToken) {
    return res.status(500).json({ ok: false, error: 'Missing BOT_TOKEN' });
  }

  if (!initData) {
    return res.status(401).json({ ok: false, error: 'Missing Telegram initData' });
  }

  const check = verifyInitData(initData, botToken);
  if (!check || !check.ok) {
    return res.status(401).json({
      ok: false,
      error: 'Invalid Telegram initData',
      reason: check?.reason || 'verification_failed'
    });
  }

  req.tgUser = check.user;
  req.tgAuth = {
    telegramId: check.user?.id ? String(check.user.id) : null,
    username: check.user?.username || null
  };

  if (check.user?.id && req.body && !req.body.userId) {
    req.body.userId = String(check.user.id);
  }

  return next();
}

module.exports.requireTelegramAuth = requireTelegramAuth;
