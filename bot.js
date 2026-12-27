const CHANNEL = process.env.CHANNEL_USERNAME || '@abaytanabingo';
const WEBAPP_URL = process.env.WEBAPP_URL || 'https://abay-tana-bingo.onrender.com';

function normalizePhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('251') && d.length === 12) return d;
  if (d.startsWith('0') && d.length === 10) return '251' + d.slice(1);
  return d;
}

async function isChannelMember(ctx, userId) {
  try {
    const clean = CHANNEL.startsWith('@') ? CHANNEL : '@' + CHANNEL;
    const member = await ctx.api.getChatMember(clean, userId);
    return ['member', 'administrator', 'creator'].includes(member.status);
  } catch (_) {
    return false;
  }
}

function attachBotHandlers(bot, pool) {
  bot.command('start', async (ctx) => {
    const uid = ctx.from && ctx.from.id;
    if (!uid) return;

    const joined = await isChannelMember(ctx, uid);
    if (!joined) {
      return ctx.reply(
        `ጨዋታውን ለመጀመር መጀመሪያ ${CHANNEL} ቻናል ይቀላቀሉ፤ ከዚያ Verify & Play ይጫኑ።`,
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: '📢 ቻናል ተቀላቀል', url: `https://t.me/${CHANNEL.replace(/^@/, '')}` }],
              [{ text: '✅ Verify & Play', callback_data: 'atb_verify_channel' }]
            ]
          }
        }
      );
    }

    await sendContactPromptOrApp(ctx, pool, uid);
  });

  bot.callbackQuery('atb_verify_channel', async (ctx) => {
    const uid = ctx.from && ctx.from.id;
    if (!uid) return;

    const joined = await isChannelMember(ctx, uid);
    if (!joined) {
      return ctx.answerCallbackQuery({
        text: `እባክዎ መጀመሪያ ${CHANNEL} ቻናልን ይቀላቀሉ።`,
        show_alert: true
      });
    }

    await ctx.answerCallbackQuery({ text: 'ቻናል ተረጋግጧል!' });
    await sendContactPromptOrApp(ctx, pool, uid);
  });

  bot.on('message:contact', async (ctx) => {
    const c = ctx.message && ctx.message.contact;
    if (!c || !ctx.from) return;

    if (c.user_id && c.user_id !== ctx.from.id) {
      return ctx.reply('እባክዎ የራስዎን ስልክ ቁጥር ብቻ ያጋሩ።');
    }

    const phone = normalizePhone(c.phone_number);
    if (!phone) {
      return ctx.reply('የስልክ ቁጥር ማንበብ አልተቻለም፤ እንደገና ይሞክሩ።');
    }

    if (pool && typeof pool.query === 'function') {
      await pool.query(
        'UPDATE users
       SET phone = $1,
           phone_verified = TRUE,
           username = COALESCE(NULLIF($3, ''), username)
       WHERE telegram_id = $2 -- ATB_SAVE_CONTACT_USERNAME',
        [phone, ctx.from.id, ctx.from.username ? ("@" + ctx.from.username) : ("user_" + ctx.from.id)]
      );
    }

    await ctx.reply('ስልክ ቁጥርዎ ተረጋግጧል። አሁን ወደ ጨዋታው መግባት ይችላሉ።', {
      reply_markup: { remove_keyboard: true }
    });

    await ctx.reply('አባይ ጣና ቢንጎ ይጀምሩ፦', {
      reply_markup: {
        inline_keyboard: [[{ text: '🎮 Play Mini App', web_app: { url: WEBAPP_URL } }]]
      }
    });
  });
}

async function sendContactPromptOrApp(ctx, pool, uid) {
  let verifiedPhone = '';
  if (pool && typeof pool.query === 'function') {
    try {
      const r = await pool.query(
        'SELECT phone, phone_verified FROM users WHERE telegram_id = $1 LIMIT 1',
        [uid]
      );
      if (r.rows && r.rows[0] && r.rows[0].phone_verified && r.rows[0].phone) {
        verifiedPhone = normalizePhone(r.rows[0].phone);
      }
    } catch (_) {}
  }

  if (verifiedPhone) {
    return ctx.reply(`መለያዎ ተረጋግጧል (${verifiedPhone})። ወደ ጨዋታው ይግቡ፦`, {
      reply_markup: {
        inline_keyboard: [[{ text: '🎮 Play Mini App', web_app: { url: WEBAPP_URL } }]]
      }
    });
  }

  return ctx.reply('መለያዎን ለማረጋገጥ እባክዎ የስልክ ቁጥርዎን ያጋሩ።', {
    reply_markup: {
      keyboard: [[{ text: '📱 ስልክ ቁጥር አጋራ (Share Contact)', request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true
    }
  });
}

module.exports = { attachBotHandlers, normalizePhone, isChannelMember };
