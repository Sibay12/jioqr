// Minimal .env loader (no dependency) + shared crash-safety helpers.
// Values already in the real environment win over the file.
const fs = require('fs'), path = require('path');
try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(line => {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/); if (!m || line.trim().startsWith('#')) return;
    let v = m[2]; if (/^(".*"|'.*')$/.test(v)) v = v.slice(1, -1);
    if (v !== '' && process.env[m[1]] === undefined) process.env[m[1]] = v;
  });
} catch (e) { /* no .env file: fine */ }

// Telegram errors carry the whole HTTP request (including the bot token in the URL).
// Never print those objects; print a short, token-free line instead.
const redact = s => String(s).replace(/(bot)?\d{8,}:[A-Za-z0-9_-]{30,}/g, '$1<redacted>');
function errText(e) {
  if (!e) return 'unknown error';
  let msg = e.message || String(e);
  const body = e.response && e.response.body;
  if (body && body.description && !msg.includes(body.description)) msg += ' — ' + body.description;
  return redact(msg);
}

// One crashing handler must never take the whole bot/admin panel down.
if (!global.__jioqrHandlers) {
  global.__jioqrHandlers = true;
  process.on('unhandledRejection', r => console.error('Unhandled rejection:', errText(r)));
  process.on('uncaughtException', e => console.error('Uncaught exception:', errText(e), e && e.stack ? '\n' + redact(e.stack.split('\n').slice(1, 4).join('\n')) : ''));
}

module.exports = { redact, errText };
