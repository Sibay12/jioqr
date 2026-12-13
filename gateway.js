// Built-in UPI payment gateway: dynamic UPI QR + automatic verification by reading
// the payment-confirmation emails in Gmail (IMAP). A payment is SUCCESS when ONE mail contains
// BOTH its orderId and its exact amount.
const QRCode = require('qrcode');
const imap = require('imap-simple');
const { simpleParser } = require('mailparser');
const { db } = require('./db');

const S = () => db.settings;
const folders = () => String(S().mailFolders || 'INBOX,[Gmail]/Spam').split(',').map(x => x.trim()).filter(Boolean);
const imapConfig = () => ({ imap: { user: S().gmailUser, password: String(S().gmailAppPassword || '').replace(/\s+/g, ''), host: 'imap.gmail.com', port: 993, tls: true, authTimeout: 20000, tlsOptions: { rejectUnauthorized: true, servername: 'imap.gmail.com' } } });
const upiLink = (orderId, amount) => `upi://pay?pa=${encodeURIComponent(S().upiId)}&pn=${encodeURIComponent(S().payeeName || 'Payment')}&am=${Number(amount).toFixed(2)}&tr=${encodeURIComponent(orderId)}&cu=INR`;

// -> { ok, qr: Buffer, link }
async function create(amount, orderId) {
  try {
    if (!S().upiId) return { ok: false, error: 'UPI ID not set (.env → UPI_ID)' };
    const qr = await QRCode.toBuffer(upiLink(orderId, amount), { width: 600, margin: 2 });
    return { ok: true, qr, link: upiLink(orderId, amount) };
  } catch (e) { return { ok: false, error: e.message }; }
}

// ---- mail matching ----
const normId = v => String(v).toLowerCase().replace(/[^a-z0-9]/g, '');
const htmlToText = h => String(h || '').replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&#8377;|&rupee;/gi, '₹').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, ' ');
function amountForms(amount) {
  const n = Number(amount), f = new Set([String(n), n.toFixed(2)]);
  for (const loc of ['en-US', 'en-IN']) { f.add(n.toLocaleString(loc, { minimumFractionDigits: 0, maximumFractionDigits: 2 })); f.add(n.toLocaleString(loc, { minimumFractionDigits: 2, maximumFractionDigits: 2 })); }
  return f;
}
function amountMatches(text, amount) {
  for (const f of amountForms(amount)) { const e = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); if (new RegExp(`(?<!\\d)(?<!\\d[.,])${e}(?!\\d)(?![.,]\\d)`).test(text)) return true; }
  return false;
}
const mailCache = new Map();
async function loadFolder(conn, folder, since) {
  await conn.openBox(folder);
  const heads = await conn.search([['SINCE', since]], { bodies: ['HEADER.FIELDS (MESSAGE-ID)'], markSeen: false });
  const uids = heads.map(h => h.attributes.uid).sort((a, b) => b - a).slice(0, 200);
  const fresh = uids.filter(u => !mailCache.has(folder + ':' + u));
  for (let i = 0; i < fresh.length; i += 50) {
    const msgs = await conn.search([['UID', fresh.slice(i, i + 50).join(',')]], { bodies: [''], markSeen: false });
    for (const it of msgs) {
      let raw = ''; for (const p of it.parts) if (p.body) raw += p.body;
      let text = ''; try { const m = await simpleParser(raw); text = [m.subject, m.text, htmlToText(m.html || m.textAsHtml)].filter(Boolean).join(' \n ').slice(0, 30000); } catch (e) {}
      const low = text.toLowerCase(); mailCache.set(folder + ':' + it.attributes.uid, { low, norm: normId(low) });
    }
  }
  if (mailCache.size > 3000) { let n = mailCache.size - 2000; for (const k of mailCache.keys()) { if (n-- <= 0) break; mailCache.delete(k); } }
  return uids.map(u => mailCache.get(folder + ':' + u)).filter(Boolean);
}
const stats = { lastRunAt: 0, lastError: '', mails: 0 };
let running = null, lastScan = 0;
// list: payment records {orderId, amount, createdAt}. Returns Set of matched orderIds.
async function verify(list, force) {
  if (!list.length || !S().gmailUser || !S().gmailAppPassword) return new Set();
  const young = list.some(p => Date.now() - p.createdAt < 180000);
  const gap = force ? 5000 : (young ? 12000 : 60000);
  if (running) { await running.catch(() => {}); }
  if (Date.now() - lastScan < gap) return new Set();
  running = (async () => {
    let conn; const hits = new Set(); lastScan = Date.now();
    try {
      const oldest = Math.min(...list.map(p => p.createdAt));
      const since = new Date(oldest - 24 * 3600e3);
      conn = await imap.connect(imapConfig());
      let mails = [];
      for (const f of folders()) { try { mails = mails.concat(await loadFolder(conn, f, since)); } catch (e) { stats.lastError = `folder ${f}: ${e.message}`; } }
      stats.mails = mails.length;
      for (const p of list) {
        const id = p.orderId.toLowerCase(), idn = normId(p.orderId);
        if (mails.some(m => { const d = m.low.includes(id); if (!d && !(idn.length >= 8 && m.norm.includes(idn))) return false; return amountMatches(d ? m.low.split(id).join(' ') : m.low, p.amount); })) hits.add(p.orderId);
      }
      stats.lastError = '';
    } catch (e) { stats.lastError = e.message; console.error('Gmail check:', e.message); }
    finally { stats.lastRunAt = Date.now(); if (conn) { try { conn.end(); } catch (e) {} } }
    return hits;
  })();
  try { return await running; } finally { running = null; }
}
async function test() {
  if (!S().gmailUser || !S().gmailAppPassword) throw new Error('Enter Gmail address and App Password first (.env)');
  let conn; const out = {};
  try {
    conn = await imap.connect(imapConfig());
    for (const f of folders()) { try { const b = await conn.openBox(f); out[f] = 'ok (' + (b && b.messages ? b.messages.total : '?') + ' mails)'; } catch (e) { out[f] = 'cannot open: ' + e.message; } }
  } finally { if (conn) { try { conn.end(); } catch (e) {} } }
  return out;
}
module.exports = { create, verify, test, stats, upiLink };
