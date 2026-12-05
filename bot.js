const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { videoToSticker, videoToSoundClip } = require('./convert');
const log = pino({ level: 'warn' });
const PAIR_NUMBER = process.env.PAIR_NUMBER; // optional: bot number digits only, to get an 8-digit pairing code instead of QR
const SEND_SOUND = process.env.SEND_SOUND !== '0'; // send the 5s mp4 with the original sound next to the sticker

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
        if (!m.message) continue;
        const msg0 = m.message;
        const inner = msg0.ephemeralMessage?.message || msg0.viewOnceMessage?.message || msg0.viewOnceMessageV2?.message || msg0.documentWithCaptionMessage?.message || msg0;
        const kind = Object.keys(inner)[0];
        const jid = m.key.remoteJid;
        console.log('inbound', kind, jid, 'fromMe=' + !!m.key.fromMe);
        if (m.key.fromMe) continue;
        if (jid.endsWith('@g.us') || jid === 'status@broadcast') continue;
        const isVid = !!inner.videoMessage || (inner.documentMessage && (inner.documentMessage.mimetype || '').startsWith('video/'));
        if (!isVid) continue;
        m.message = inner;
        const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: log, reuploadRequest: sock.updateMediaMessage });
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stk-'));
        const inp = path.join(tmp, 'in.mp4'), out = path.join(tmp, 'out.webp'), clipOut = path.join(tmp, 'out.mp4');
        fs.writeFileSync(inp, buf);
        await videoToSticker(inp, out);
        await sock.sendMessage(jid, { sticker: fs.readFileSync(out) }, { quoted: m });
        console.log('sticker sent', jid, fs.statSync(out).size);
        if (SEND_SOUND) {
          const clip = await videoToSoundClip(inp, clipOut);
          if (clip) {
            await sock.sendMessage(jid, { video: fs.readFileSync(clip), mimetype: 'video/mp4' }, { quoted: m });
            console.log('sound clip sent', jid, fs.statSync(clip).size);
          } else {
            console.log('no audio in source, sticker only', jid);
          }
        }
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch (e) { console.error('fail', e.message); }
    }
  });
}
if (!PAIR_NUMBER && !fs.existsSync(path.join(process.env.AUTH_DIR || 'auth', 'creds.json'))) {
  console.log('No PAIR_NUMBER set and not paired yet. Idle. Set PAIR_NUMBER to pair.');
  setInterval(() => {}, 60000);
} else start();
