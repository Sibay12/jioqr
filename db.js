// Tiny JSON database. Local: data/db.json. Render/cloud: set MONGODB_URI and the whole state is kept in MongoDB instead.
const { errText } = require('./env');
const fs = require('fs'), path = require('path');
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'db.json');
const URI = process.env.MONGODB_URI || '';
const db = { settings: {}, users: [], payments: [], qrlogs: [], counters: {} };

const DEFAULTS = {
  botToken: '',
  upiId: '', payeeName: '',
  gmailUser: '', gmailAppPassword: '', mailFolders: 'INBOX,[Gmail]/Spam',
  freeCredit: 5,      // ₹ given free to every brand-new user, one time
  qrPrice: 5,         // ₹ deducted per serial-QR generated
  minTopup: 5,        // ₹ minimum wallet top-up amount
  maxTopup: 100,       // ₹ maximum wallet top-up amount
  adminChatId: ''
};
const ENVMAP = {
  BOT_TOKEN: 'botToken', UPI_ID: 'upiId', PAYEE_NAME: 'payeeName',
  GMAIL_USER: 'gmailUser', GMAIL_APP_PASSWORD: 'gmailAppPassword', MAIL_FOLDERS: 'mailFolders',
  FREE_CREDIT: 'freeCredit', QR_PRICE: 'qrPrice', MIN_TOPUP: 'minTopup', MAX_TOPUP: 'maxTopup',
  ADMIN_CHAT_ID: 'adminChatId'
};
let coll = null, timer = null;

function applyDefaults() {
  db.settings = Object.assign({}, DEFAULTS, db.settings);
  for (const [e, k] of Object.entries(ENVMAP)) if (process.env[e]) db.settings[k] = process.env[e];
  db.settings.freeCredit = Number(db.settings.freeCredit) || 0;
  db.settings.qrPrice = Number(db.settings.qrPrice) || 5;
  db.settings.minTopup = Number(db.settings.minTopup) || 5;
  db.settings.maxTopup = Number(db.settings.maxTopup) || 100;
  ['users', 'payments', 'qrlogs'].forEach(k => { if (!Array.isArray(db[k])) db[k] = []; });
}
async function init() {
  if (URI) {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(URI, { serverSelectionTimeoutMS: 20000 });
    await client.connect();
    coll = client.db(process.env.MONGODB_DB || 'qrserialbot').collection('state');
    const doc = await coll.findOne({ _id: 'db' });
    if (doc && doc.json) Object.assign(db, JSON.parse(doc.json));
    console.log('  Database: MongoDB (persistent)');
  } else {
    fs.mkdirSync(DIR, { recursive: true });
    try { Object.assign(db, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) {}
    console.log('  Database: local JSON file (' + FILE + ')');
  }
  applyDefaults();
}
const ready = init();

let writing = false, again = false;
async function flush() {
  clearTimeout(timer);
  if (coll) {
    if (writing) { again = true; return; } writing = true;
    try { await coll.replaceOne({ _id: 'db' }, { _id: 'db', json: JSON.stringify(db), at: new Date() }, { upsert: true }); }
    catch (e) { console.error('Mongo save failed:', errText(e)); }
    writing = false; if (again) { again = false; save(); }
    return;
  }
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, FILE);
}
function save() { clearTimeout(timer); timer = setTimeout(flush, coll ? 1500 : 300); }
function nid(k) { db.counters[k] = (db.counters[k] || 0) + 1; save(); return db.counters[k]; }

function getUser(chatId) {
  let u = db.users.find(x => x.chatId === chatId);
  if (!u) {
    u = { chatId, wallet: db.settings.freeCredit, freeCreditGiven: true, createdAt: Date.now() };
    db.users.push(u); save();
  }
  return u;
}

process.on('exit', () => { if (!coll) { try { flush(); } catch (e) {} } });
// Flush on shutdown (works for both the local JSON file and MongoDB).
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { try { await flush(); } catch (e) {} process.exit(0); });

module.exports = { db, save, flush, nid, getUser, ready, DIR, FILE, isMongo: () => !!coll };
