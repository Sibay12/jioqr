const { errText } = require('./env');
const express = require('express');
const path = require('path');
const { db, save, ready: dbReady } = require('./db');
const botApi = require('./bot'); // also starts the Telegram bot

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
if (!process.env.ADMIN_PASSWORD) console.warn('  WARNING: ADMIN_PASSWORD is not set — using the default "admin123". Set a real one in .env / Render env vars.');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---- very simple password check (header: x-admin-password) ----
function auth(req, res, next) {
  if (req.get('x-admin-password') !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Wrong admin password' });
  next();
}
app.post('/api/login', (req, res) => {
  if (String(req.body.password || '') !== ADMIN_PASSWORD) return res.status(401).json({ ok: false });
  res.json({ ok: true });
});

function startOfTodayMs() {
  const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime();
}

app.get('/api/state', auth, (req, res) => {
  const t0 = startOfTodayMs();
  const paid = db.payments.filter(p => p.status === 'PAID');
  const paidToday = paid.filter(p => p.paidAt >= t0);
  const qrToday = db.qrlogs.filter(q => q.at >= t0);
  res.json({
    totalUsers: db.users.length,
    walletTotal: db.users.reduce((a, u) => a + Number(u.wallet || 0), 0),
    revenueToday: paidToday.reduce((a, p) => a + Number(p.amount), 0),
    revenueTotal: paid.reduce((a, p) => a + Number(p.amount), 0),
    qrGeneratedToday: qrToday.length,
    qrGeneratedTotal: db.qrlogs.length,
    pendingPaymentsCount: db.payments.filter(p => p.status === 'PENDING').length
  });
});

app.get('/api/users', auth, (req, res) => {
  res.json(db.users.slice().sort((a, b) => b.createdAt - a.createdAt));
});

app.post('/api/users/:chatId/message', auth, async (req, res) => {
  try {
    await botApi.sendUserMessage(Number(req.params.chatId), String(req.body.text || ''));
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: errText(e) }); }
});

app.get('/api/payments', auth, (req, res) => {
  const status = req.query.status; // optional filter: PENDING | PAID
  let list = db.payments.slice().sort((a, b) => b.createdAt - a.createdAt);
  if (status) list = list.filter(p => p.status === status);
  res.json(list.slice(0, 500));
});

app.post('/api/payments/:orderId/approve', auth, async (req, res) => {
  try {
    const p = await botApi.manualApprovePayment(req.params.orderId);
    res.json({ ok: true, payment: p });
  } catch (e) { res.status(400).json({ error: errText(e) }); }
});

app.get('/api/qrlogs', auth, (req, res) => {
  res.json(db.qrlogs.slice().sort((a, b) => b.at - a.at).slice(0, 500));
});

(async () => {
  await dbReady;
  await botApi.ready;
  app.listen(PORT, () => console.log(`Admin panel: http://localhost:${PORT}/admin.html  (password in .env ADMIN_PASSWORD)`));
})().catch(e => { console.error('Startup failed:', errText(e)); process.exit(1); });
