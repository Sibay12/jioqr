# QR Serial Bot

Standalone Telegram bot (separate from jpw-multibot-render, its own payment system):

1. New user gets a one-time free credit (default ₹5) in their wallet.
2. User can top up the wallet by entering any amount between ₹5–₹100 — the bot
   generates a **dynamic UPI QR** for that amount.
3. The bot checks your Gmail (via IMAP) for the payment-confirmation email and,
   once it finds a match (same amount + order ID), credits the wallet automatically.
   There's also a "✅ I've Paid - Check Payment" button for an instant manual check.
4. To generate a serial QR, the user picks **STB** or **Router/IDU**, then sends
   the serial number (RSN). The bot deducts ₹5 from the wallet and sends back a
   QR code image of that device's fixed XML format with the serial number filled in,
   captioned with the amount deducted, the RSN, and the device type.

Fixed device templates live in `formats.js` — only the `SRNO` tag changes per order;
everything else (MFRNAME, MODELNO, EAN, MACID, CHIPID / SSID / PWD) is fixed exactly
as provided.

## Admin panel

`run.bat` starts both the Telegram bot **and** a small admin web panel at
`http://localhost:3000/admin.html` (password = `ADMIN_PASSWORD` in `.env`).

It shows:
- Total users, total wallet balance across users
- Today's revenue and total revenue (from confirmed top-up payments)
- QR's generated today / total
- Pending payment requests, with a one-click **Approve** button (manually credits
  the wallet even if the Gmail auto-check hasn't matched it yet)
- Full user list, with a box to send any user a direct Telegram message
- Recent QR generations log
- Full payment history

Set `ADMIN_CHAT_ID` in `.env` to your own Telegram chat ID (DM `@userinfobot` to
find it) — you'll then get a Telegram notification every time a payment is
confirmed (auto or manually approved) and every time a customer generates a QR.

## Local testing (Windows desktop)

1. Install [Node.js](https://nodejs.org) (v18 or later) if you don't have it.
2. Double-click **run.bat**.
   - First run: it creates `.env` from `.env.example` and asks you to fill it in
     (BOT_TOKEN from @BotFather, UPI_ID, PAYEE_NAME, GMAIL_USER, GMAIL_APP_PASSWORD,
     ADMIN_PASSWORD, ADMIN_CHAT_ID).
   - Run it again after filling in `.env` — it installs dependencies and starts
     the bot + admin panel.
3. Open your bot in Telegram and send `/start`.
4. Open `http://localhost:3000/admin.html` in your browser and log in.
5. Test the full flow: add balance → pay the UPI QR for real → confirm the wallet
   gets credited (or approve it manually from the admin panel) → generate a
   serial QR for both STB and Router → watch the numbers update in the admin panel
   and the notifications arrive in your admin Telegram chat.

Data is stored locally in `data/db.json` while testing (no MongoDB needed).

## Moving to Render

Once everything checks out locally, say so and the Render version (render.yaml +
MongoDB persistence, same as jpw-multibot-render) gets built next — the bot code
itself (`bot.js`, `gateway.js`, `formats.js`) stays the same either way.

## Notes / things to double check before going live

- `GMAIL_APP_PASSWORD` must be a 16-character **Gmail App Password**, not your normal
  Gmail password (requires 2-Step Verification enabled on the Google account).
- The serial-number check (`formats.js` → `isValidSerial`) currently accepts
  6–30 letters/digits. Tell me if STB/Router serials need a stricter rule.
- `sessions` (what each chat is currently doing) is kept in memory only — if the bot
  restarts mid-flow, the user just needs to tap the menu button again.
