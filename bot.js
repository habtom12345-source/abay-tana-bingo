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


// ATB_MAIN_MENU_CMDS
const ATB_MENU_COMMANDS = [
  { command: 'start', description: 'Start / ዋና ሜኑ' },
  { command: 'register', description: 'Register / መመዝገቢያ' },
  { command: 'play', description: 'Play / ጨዋታ ጀምር' },
  { command: 'deposit', description: 'Deposit / ሂሳብ አስገባ' },
  { command: 'balance', description: 'Balance / ቀሪ ሂሳብ' },
  { command: 'withdraw', description: 'Withdraw / ወጪ አድርግ' },
  { command: 'transfer', description: 'Transfer / ገንዘብ አስተላልፍ' },
  { command: 'invite', description: 'Invite / ጓደኛ ጋብዝ' },
  { command: 'support', description: 'Support / ድጋፍ' }
];

async function atbSyncBotMenu() {
  try {
    if (bot && bot.telegram && typeof bot.telegram.setMyCommands === 'function') {
      await bot.telegram.setMyCommands(ATB_MENU_COMMANDS);
      console.log('[ATB_MENU] setMyCommands synced');
    }
  } catch (e) {
    console.error('[ATB_MENU] sync error:', e && e.message ? e.message : e);
  }
}

const ATB_WEBAPP_URL = process.env.WEBAPP_URL || process.env.RENDER_EXTERNAL_URL || 'https://abay-tana-bingo.onrender.com';

function atbOpenMiniAppKeyboard(label) {
  return {
    reply_markup: {
      inline_keyboard: [[{ text: label || '🌊 አባይ ጣና ቢንጎ ክፈት', web_app: { url: ATB_WEBAPP_URL } }]]
    }
  };
}

if (typeof bot !== 'undefined' && bot && typeof bot.command === 'function') {
  bot.command('register', (ctx) => ctx.reply('📝 ምዝገባ በMini App ውስጥ ይከናወናል። 20 ብር የመጀመሪያ ቦነስ ተግባራዊ ነው።', atbOpenMiniAppKeyboard('📝 ምዝገባ / Mini App')));
  bot.command('play', (ctx) => ctx.reply('🎮 ጨዋታ ለመጀመር ከታች ያለውን ቁልፍ ይጫኑ።', atbOpenMiniAppKeyboard('🎮 ጨዋታ ጀምር')));
  bot.command('deposit', (ctx) => ctx.reply('⬇️ ገቢ (Deposit) ለማድረግ Mini App Wallet ይክፈቱ (ዝቅተኛ 20 ብር)።', atbOpenMiniAppKeyboard('⬇️ ገቢ አስገባ')));
  bot.command('balance', (ctx) => ctx.reply('💼 ቀሪ ሂሳብዎን በWallet ውስጥ ይመልከቱ።', atbOpenMiniAppKeyboard('💼 ቀሪ ሂሳብ')));
  bot.command('withdraw', (ctx) => ctx.reply('⬆️ ወጪ (Withdraw) ለማድረግ Mini App Wallet ይክፈቱ (ዝቅተኛ 200 ብር)።', atbOpenMiniAppKeyboard('⬆️ ወጪ አድርግ')));
  bot.command('transfer', (ctx) => ctx.reply('💸 የገንዘብ ዝውውር አገልግሎት በቅርቡ በWallet ይገኛል።', atbOpenMiniAppKeyboard('💸 Wallet ክፈት')));
  bot.command('invite', (ctx) => {
    const uname = (ctx.botInfo && ctx.botInfo.username) ? ctx.botInfo.username : '';
    const link = uname ? ('https://t.me/' + uname + '?start=ref_' + ctx.from.id) : ATB_WEBAPP_URL;
    return ctx.reply('👥 ጓደኛ ይጋብዙ:\n' + link);
  });
  bot.command('support', (ctx) => ctx.reply('🛟 ድጋፍ ለማግኘት @habtishEthiopia12 ያነጋግሩ።'));
}

setTimeout(atbSyncBotMenu, 2500);
