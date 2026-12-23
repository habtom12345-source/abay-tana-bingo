
bot.on('message:contact', async (ctx) => {
  const c = ctx.message.contact;
  if (c.user_id !== ctx.from.id) {
    return ctx.reply('እባክዎ የራስዎን ስልክ ቁጥር ብቻ ያጋሩ።');
  }
  await pool.query(
    `UPDATE users SET phone = $1, phone_verified = TRUE WHERE telegram_id = $2`,
    [c.phone_number, ctx.from.id]
  );
  await ctx.reply('ስልክ ቁጥርዎ ተረጋግጧል። አሁን ወደ ጨዋታው መግባት ይችላሉ።', {
    reply_markup: { remove_keyboard: true }
  });
});
