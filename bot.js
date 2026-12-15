const { errText } = require('./env');
const TelegramBot = require('node-telegram-bot-api');
const { db, save, nid, getUser, ready } = require('./db');
const gateway = require('./gateway');
const { isValidSerial, buildSerialQr, TEMPLATES } = require('./formats');

const TOKEN = (process.env.BOT_TOKEN || '').trim();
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

// Wrap every Telegram handler so a failure is logged (short, token-free) instead of crashing the process.
const guard = (name, fn) => async (...args) => {
  try { await fn(...args); } catch (e) { console.error(`[${name}] ${errText(e)}`); }
};

function notifyAdmin(text) {
  const adminId = db.settings.adminChatId;
  if (!adminId || !botRef) return;
  botRef.sendMessage(adminId, text, { parse_mode: 'Markdown' })
    .catch(e => console.error('notifyAdmin:', errText(e)));
}
function money(n) { return '₹' + Number(n).toFixed(2).replace(/\.00$/, ''); }

async function start() {
  await ready; // wait for db to load before taking traffic
  // autoStart:false so we can clear any old webhook first (a leftover webhook makes polling fail with 409).
  const bot = new TelegramBot(TOKEN, { polling: { autoStart: false, interval: 800, params: { timeout: 30 } } });
  botRef = bot;

  let lastPollErr = '', lastPollAt = 0;
  bot.on('polling_error', e => {
    const t = errText(e), now = Date.now();
    if (t === lastPollErr && now - lastPollAt < 30000) return; // don't spam the log
    lastPollErr = t; lastPollAt = now;
    console.error('polling_error:', t);
    if (/409/.test(t)) console.error('  → Another copy of this bot is running with the same BOT_TOKEN (local PC, Render, another server). Stop the other one.');
    if (/401/.test(t)) console.error('  → BOT_TOKEN is invalid or was revoked. Get a fresh one from @BotFather.');
  });
  bot.on('webhook_error', e => console.error('webhook_error:', errText(e)));

  async function sendMainMenu(chatId, extra) {
    const u = getUser(chatId);
    await bot.sendMessage(chatId, (extra ? extra + '\n\n' : '') +
      `Your wallet balance: *${money(u.wallet)}*\n\nWhat would you like to do?`,
      Object.assign({ parse_mode: 'Markdown' }, mainMenu()));
  }

  bot.onText(/^\/start/, guard('start', async msg => {
    const chatId = msg.chat.id;
    const isNew = !db.users.find(x => x.chatId === chatId);
    getUser(chatId);
    sessions.delete(chatId);
    const welcome = isNew
      ? `Welcome! 🎉 You've received a one-time free credit of *${money(db.settings.freeCredit)}* — enough for your first QR.`
      : `Welcome back!`;
    await sendMainMenu(chatId, welcome);
  }));

  bot.onText(/^\/balance/, guard('balance', msg => sendMainMenu(msg.chat.id)));

  // ---- Button taps ----
  bot.on('callback_query', guard('callback_query', async q => {
    try { await bot.answerCallbackQuery(q.id); } catch (e) {}
    if (!q.message || !q.message.chat) return; // very old / inline messages carry no chat
    const chatId = q.message.chat.id;
    const data = String(q.data || '');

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
      if (!p || p.chatId !== chatId) return bot.sendMessage(chatId, 'That payment request was not found.');
      if (p.status === 'PAID') return bot.sendMessage(chatId, 'This payment was already confirmed. ✅');
      const hits = await gateway.verify([{ orderId: p.orderId, amount: p.amount, createdAt: p.createdAt }], true);
      if (hits.has(orderId)) {
        if (creditPayment(p)) return sendMainMenu(chatId, `✅ Payment of ${money(p.amount)} confirmed and added to your wallet!`);
        return bot.sendMessage(chatId, 'This payment was already confirmed. ✅');
      }
      return bot.sendMessage(chatId, '⏳ Payment not found yet. If you just paid, wait a few seconds and tap the button again.', {
        reply_markup: { inline_keyboard: [[{ text: '✅ Check Again', callback_data: 'checkpay:' + orderId }]] }
      });
    }
  }));

  // Synchronous on purpose: the PAID check + credit happen with no await in between,
  // so the 20s background checker and the "Check Payment" button can never both credit.
  // Returns true only for the call that actually credited the wallet.
  function creditPayment(p, via) {
    if (p.status === 'PAID') return false;
    p.status = 'PAID'; p.paidAt = Date.now(); p.via = via || 'auto';
    const u = getUser(p.chatId);
    u.wallet = Number(u.wallet || 0) + Number(p.amount);
    save();
    notifyAdmin(`💰 Payment ${via === 'manual' ? 'manually approved' : 'confirmed'}: *${money(p.amount)}* from chat ${p.chatId}\nOrder: \`${p.orderId}\`\nWallet now: ${money(u.wallet)}`);
    return true;
  }
  creditPaymentRef = creditPayment;
  readyResolve();

  // ---- Plain text messages (amount / serial number entry) ----
  bot.on('message', guard('message', async msg => {
    if (!msg.text || msg.text.startsWith('/')) return;
    const chatId = msg.chat.id;
    const s = sessions.get(chatId);
    if (!s) return; // not in a flow — ignore stray text

    if (s.step === 'await_amount') {
      const amt = Math.round(Number(String(msg.text).trim()) * 100) / 100;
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
      // Everything from here to the deduction is synchronous: the session is consumed first and the
      // wallet is charged before any await, so two quick messages can't both pass the balance check.
      sessions.delete(chatId);
      const u = getUser(chatId);
      const price = Number(db.settings.qrPrice);
      if (u.wallet < price) {
        return sendMainMenu(chatId, `You need at least ${money(price)} in your wallet to generate a QR.`);
      }
      u.wallet = Number(u.wallet) - price;
      const log = { chatId, deviceType: s.deviceType, serial, price, at: Date.now() };
      db.qrlogs.push(log);
      save();
      try {
        const { qr, label } = await buildSerialQr(s.deviceType, serial);
        await bot.sendPhoto(chatId, qr, {
          caption: `✅ QR generated\nDevice: *${label}*\nRSN: \`${serial}\`\nAmount deducted: *${money(price)}*\nWallet balance now: *${money(u.wallet)}*`,
          parse_mode: 'Markdown'
        }, { filename: 'serial-qr.png', contentType: 'image/png' });
        notifyAdmin(`🖨 QR generated by chat ${chatId}\nDevice: *${label}*\nRSN: \`${serial}\`\nDeducted: ${money(price)}`);
        await sendMainMenu(chatId);
      } catch (e) {
        // Customer was charged but never got the QR → refund and undo the log entry.
        console.error('QR generation failed:', errText(e));
        const i = db.qrlogs.indexOf(log); if (i !== -1) db.qrlogs.splice(i, 1);
        u.wallet = Number(u.wallet) + price;
        save();
        bot.sendMessage(chatId, `⚠️ Could not generate the QR (${money(price)} refunded). Please try again.`).catch(() => {});
      }
      return;
    }
  }));

  // ---- Background: auto-check pending top-up payments every 20s, notify on success ----
  setInterval(guard('payment-check', async () => {
    const pending = db.payments.filter(p => p.status === 'PENDING');
    if (!pending.length) return;
    const hits = await gateway.verify(pending.map(p => ({ orderId: p.orderId, amount: p.amount, createdAt: p.createdAt })), false);
    for (const p of pending) {
      if (hits.has(p.orderId) && creditPayment(p, 'auto')) {
        bot.sendMessage(p.chatId, `✅ Payment of ${money(p.amount)} confirmed and added to your wallet!`).catch(e => console.error('notify user:', errText(e)));
      }
    }
  }), 20000);

  try { await bot.deleteWebHook(); } catch (e) { console.error('deleteWebHook:', errText(e)); }
  await bot.startPolling();
  console.log('QR Serial Bot is running. Press Ctrl+C to stop.');
}

start().catch(e => { console.error('Fatal error starting bot:', errText(e)); process.exit(1); });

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
    if (creditPaymentRef(p, 'manual')) {
      botRef.sendMessage(p.chatId, `✅ Your payment of ${money(p.amount)} was approved by the admin and added to your wallet!`).catch(e => console.error('notify user:', errText(e)));
    }
    return p;
  }
};
