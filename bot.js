require('./env');
const TelegramBot = require('node-telegram-bot-api');
const { db, save, nid, getUser, ready } = require('./db');
const gateway = require('./gateway');
const { isValidSerial, buildSerialQr, TEMPLATES } = require('./formats');

const TOKEN = process.env.BOT_TOKEN || '';
if (!TOKEN) {
  console.error('\n  ERROR: BOT_TOKEN is not set. Copy .env.example to .env and fill it in.\n');
  process.exit(1);
}

// In-memory "what is this chat currently doing" state (lost on restart — fine for this flow).
const sessions = new Map(); // chatId -> { step, deviceType }

const mainMenu = () => ({
  reply_markup: {
    inline_keyboard: [
      [{ text: '🖨 Generate Serial QR', callback_data: 'gen' }],
      [{ text: '💰 Add Balance', callback_data: 'topup' }],
      [{ text: '📊 My Balance', callback_data: 'balance' }]
    ]
  }
});

const deviceMenu = () => ({
  reply_markup: {
    inline_keyboard: [
      [{ text: 'STB (Set-Top-Box)', callback_data: 'dev:STB' }],
      [{ text: 'Router / IDU', callback_data: 'dev:ROUTER' }]
    ]
  }
});

let botRef = null;
let creditPaymentRef = null;
let readyResolve;
const modReady = new Promise(r => { readyResolve = r; });
function notifyAdmin(text) {
  const adminId = db.settings.adminChatId;
  if (!adminId || !botRef) return;
  botRef.sendMessage(adminId, text, { parse_mode: 'Markdown' }).catch(() => {});
}
function money(n) { return '₹' + Number(n).toFixed(2).replace(/\.00$/, ''); }

async function start() {
  await ready; // wait for db to load before taking traffic
  const bot = new TelegramBot(TOKEN, { polling: { interval: 800, params: { timeout: 30 } } });
  botRef = bot;
  console.log('QR Serial Bot is running. Press Ctrl+C to stop.');

  bot.on('polling_error', e => console.error('polling_error:', e.message));

  async function sendMainMenu(chatId, extra) {
    const u = getUser(chatId);
    await bot.sendMessage(chatId, (extra ? extra + '\n\n' : '') +
      `Your wallet balance: *${money(u.wallet)}*\n\nWhat would you like to do?`,
      Object.assign({ parse_mode: 'Markdown' }, mainMenu()));
  }

  bot.onText(/^\/start/, async msg => {
    const chatId = msg.chat.id;
    const isNew = !db.users.find(x => x.chatId === chatId);
    const u = getUser(chatId);
    sessions.delete(chatId);
    const welcome = isNew
      ? `Welcome! 🎉 You've received a one-time free credit of *${money(db.settings.freeCredit)}* — enough for your first QR.`
      : `Welcome back!`;
    await sendMainMenu(chatId, welcome);
  });

  bot.onText(/^\/balance/, async msg => sendMainMenu(msg.chat.id));

  // ---- Button taps ----
  bot.on('callback_query', async q => {
    const chatId = q.message.chat.id;
    try { await bot.answerCallbackQuery(q.id); } catch (e) {}
    const data = q.data;

    if (data === 'balance') return sendMainMenu(chatId);

    if (data === 'gen') {
      const u = getUser(chatId);
      if (u.wallet < db.settings.qrPrice) {
        return sendMainMenu(chatId, `You need at least ${money(db.settings.qrPrice)} in your wallet to generate a QR. Please add balance first.`);
      }
      sessions.set(chatId, { step: 'choose_device' });
      return bot.sendMessage(chatId, 'Select the device type:', deviceMenu());
    }

    if (data.startsWith('dev:')) {
      const deviceType = data.slice(4);
      if (!TEMPLATES[deviceType]) return;
      const u = getUser(chatId);
      if (u.wallet < db.settings.qrPrice) {
        sessions.delete(chatId);
        return sendMainMenu(chatId, `You need at least ${money(db.settings.qrPrice)} in your wallet to generate a QR.`);
      }
      sessions.set(chatId, { step: 'await_serial', deviceType });
      return bot.sendMessage(chatId, `Device: *${TEMPLATES[deviceType].label}*\n\nNow send the serial number (RSN).`, { parse_mode: 'Markdown' });
    }

    if (data === 'topup') {
      sessions.set(chatId, { step: 'await_amount' });
      return bot.sendMessage(chatId,
        `Enter the amount you want to add to your wallet.\nMinimum ${money(db.settings.minTopup)}, maximum ${money(db.settings.maxTopup)}.`);
    }

    if (data.startsWith('checkpay:')) {
      const orderId = data.slice(9);
      const p = db.payments.find(x => x.orderId === orderId);
      if (!p) return bot.sendMessage(chatId, 'That payment request was not found.');
      if (p.status === 'PAID') return bot.sendMessage(chatId, 'This payment was already confirmed. ✅');
      const hits = await gateway.verify([{ orderId: p.orderId, amount: p.amount, createdAt: p.createdAt }], true);
      if (hits.has(orderId)) {
        await creditPayment(p);
        return sendMainMenu(chatId, `✅ Payment of ${money(p.amount)} confirmed and added to your wallet!`);
      }
      return bot.sendMessage(chatId, '⏳ Payment not found yet. If you just paid, wait a few seconds and tap the button again.', {
        reply_markup: { inline_keyboard: [[{ text: '✅ Check Again', callback_data: 'checkpay:' + orderId }]] }
      });
    }
  });

  async function creditPayment(p, via) {
    if (p.status === 'PAID') return;
    p.status = 'PAID'; p.paidAt = Date.now(); p.via = via || 'auto';
    const u = getUser(p.chatId);
    u.wallet = Number(u.wallet || 0) + Number(p.amount);
    save();
    notifyAdmin(`💰 Payment ${via === 'manual' ? 'manually approved' : 'confirmed'}: *${money(p.amount)}* from chat ${p.chatId}\nOrder: \`${p.orderId}\`\nWallet now: ${money(u.wallet)}`);
  }
  creditPaymentRef = creditPayment;
  readyResolve();

  // ---- Plain text messages (amount / serial number entry) ----
  bot.on('message', async msg => {
    if (!msg.text || msg.text.startsWith('/')) return;
    const chatId = msg.chat.id;
    const s = sessions.get(chatId);
    if (!s) return; // not in a flow — ignore stray text

    if (s.step === 'await_amount') {
      const amt = Number(String(msg.text).trim());
      if (!Number.isFinite(amt) || amt < db.settings.minTopup || amt > db.settings.maxTopup) {
        return bot.sendMessage(chatId, `Please enter a number between ${money(db.settings.minTopup)} and ${money(db.settings.maxTopup)}.`);
      }
      sessions.delete(chatId);
      const orderId = 'TOPUP' + Date.now() + nid('pay');
      const res = await gateway.create(amt, orderId);
      if (!res.ok) return bot.sendMessage(chatId, '⚠️ Could not create payment QR: ' + res.error);
      db.payments.push({ orderId, chatId, amount: amt, createdAt: Date.now(), status: 'PENDING' });
      save();
      await bot.sendPhoto(chatId, res.qr, {
        caption: `Scan this UPI QR to pay *${money(amt)}*.\n\nAfter paying, tap "Check Payment" below.`,
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '✅ I\'ve Paid - Check Payment', callback_data: 'checkpay:' + orderId }]] }
      }, { filename: 'pay.png', contentType: 'image/png' });
      return;
    }

    if (s.step === 'await_serial') {
      const serial = String(msg.text).trim();
      if (!isValidSerial(serial)) {
        return bot.sendMessage(chatId, 'That does not look like a valid serial number (letters/numbers, 6-30 characters). Please send it again.');
      }
      const u = getUser(chatId);
      if (u.wallet < db.settings.qrPrice) {
        sessions.delete(chatId);
        return sendMainMenu(chatId, `You need at least ${money(db.settings.qrPrice)} in your wallet to generate a QR.`);
      }
      try {
        const { qr, label } = await buildSerialQr(s.deviceType, serial);
        u.wallet = Number(u.wallet) - Number(db.settings.qrPrice);
        db.qrlogs.push({ chatId, deviceType: s.deviceType, serial, price: db.settings.qrPrice, at: Date.now() });
        save();
        sessions.delete(chatId);
        await bot.sendPhoto(chatId, qr, {
          caption: `✅ QR generated\nDevice: *${label}*\nRSN: \`${serial}\`\nAmount deducted: *${money(db.settings.qrPrice)}*\nWallet balance now: *${money(u.wallet)}*`,
          parse_mode: 'Markdown'
        }, { filename: 'serial-qr.png', contentType: 'image/png' });
        notifyAdmin(`🖨 QR generated by chat ${chatId}\nDevice: *${label}*\nRSN: \`${serial}\`\nDeducted: ${money(db.settings.qrPrice)}`);
        await sendMainMenu(chatId);
      } catch (e) {
        bot.sendMessage(chatId, '⚠️ Could not generate QR: ' + e.message);
      }
      return;
    }
  });

  // ---- Background: auto-check pending top-up payments every 20s, notify on success ----
  setInterval(async () => {
    const pending = db.payments.filter(p => p.status === 'PENDING');
    if (!pending.length) return;
    try {
      const hits = await gateway.verify(pending.map(p => ({ orderId: p.orderId, amount: p.amount, createdAt: p.createdAt })), false);
      for (const p of pending) {
        if (hits.has(p.orderId)) {
          await creditPayment(p, 'auto');
          bot.sendMessage(p.chatId, `✅ Payment of ${money(p.amount)} confirmed and added to your wallet!`).catch(() => {});
        }
      }
    } catch (e) { /* logged inside gateway.verify */ }
  }, 20000);
}

start().catch(e => { console.error('Fatal error starting bot:', e); process.exit(1); });

module.exports = {
  ready: modReady,
  getBot: () => botRef,
  notifyAdmin,
  sendUserMessage: async (chatId, text) => { if (!botRef) throw new Error('bot not ready'); return botRef.sendMessage(chatId, text); },
  manualApprovePayment: async orderId => {
    const p = db.payments.find(x => x.orderId === orderId);
    if (!p) throw new Error('Payment not found');
    if (p.status === 'PAID') return p;
    if (!creditPaymentRef) throw new Error('bot not ready');
    await creditPaymentRef(p, 'manual');
    try { botRef.sendMessage(p.chatId, `✅ Your payment of ${money(p.amount)} was approved by the admin and added to your wallet!`); } catch (e) {}
    return p;
  }
};
