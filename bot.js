const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { videoToSticker } = require('./convert');
const log = pino({ level: 'warn' });
const PAIR_NUMBER = process.env.PAIR_NUMBER; // optional: bot number digits only, to get an 8-digit pairing code instead of QR

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(process.env.AUTH_DIR || 'auth');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({ version, auth: state, logger: log, printQRInTerminal: false });
  if (PAIR_NUMBER && !sock.authState.creds.registered) {
    setTimeout(async () => console.log('PAIRING CODE:', await sock.requestPairingCode(PAIR_NUMBER)), 3000);
  }
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr && !PAIR_NUMBER) qrcode.generate(qr, { small: true });
    if (connection === 'open') console.log('bot connected');
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code !== DisconnectReason.loggedOut) start(); else console.log('logged out, delete auth/ and re-pair');
    }
  });
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      try {
        if (!m.message || m.key.fromMe) continue;
        const jid = m.key.remoteJid;
        if (jid.endsWith('@g.us') || jid === 'status@broadcast') continue;
        const msg = m.message.videoMessage ? m : null;
        if (!msg) {
          continue;
        }
        const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: log, reuploadRequest: sock.updateMediaMessage });
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stk-'));
        const inp = path.join(tmp, 'in.mp4'), out = path.join(tmp, 'out.webp');
        fs.writeFileSync(inp, buf);
        await videoToSticker(inp, out);
        await sock.sendMessage(jid, { sticker: fs.readFileSync(out) }, { quoted: m });
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch (e) { console.error('fail', e.message); }
    }
  });
}
if (!PAIR_NUMBER && !fs.existsSync(path.join(process.env.AUTH_DIR || 'auth', 'creds.json'))) {
  console.log('No PAIR_NUMBER set and not paired yet. Idle. Set PAIR_NUMBER to pair.');
  setInterval(() => {}, 60000);
} else start();
