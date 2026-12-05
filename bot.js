const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion, prepareWAMessageMedia, generateWAMessageFromContent, proto } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { videoToSticker, audioToOggOpus, computeWaveform } = require('./convert');
const { attachAudio, installStickerAudioPatch } = require('./patch');
const log = pino({ level: 'warn' });
const PAIR_NUMBER = process.env.PAIR_NUMBER;
const SOUND = process.env.SEND_SOUND !== '0';
const MAX_STICKER_SECONDS = 10;           // WhatsApp's animated sticker ceiling
const MAX_VIDEO_BYTES = 15 * 1024 * 1024; // above this the video goes back as a document

installStickerAudioPatch(proto);

const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';

// sticker with the video's own sound embedded in StickerMessage field 26
async function sendSoundSticker(sock, jid, stickerBuf, oggPath, seconds, quoted) {
  const audioBuf = fs.readFileSync(oggPath);
  const upAudio = await prepareWAMessageMedia(
    { audio: audioBuf, mimetype: AUDIO_MIMETYPE, seconds },
    { upload: sock.waUploadToServer });
  const waveform = await computeWaveform(oggPath);
  const upSticker = await prepareWAMessageMedia(
    { sticker: stickerBuf, isAnimated: true },
    { upload: sock.waUploadToServer });

  const a = upAudio.audioMessage;
  const audioBytes = proto.Message.AudioMessage.encode(proto.Message.AudioMessage.create({
    url: a.url,
    mimetype: AUDIO_MIMETYPE,
    fileSha256: a.fileSha256,
    fileLength: a.fileLength,
    seconds,
    ptt: true,
    mediaKey: a.mediaKey,
    fileEncSha256: a.fileEncSha256,
    directPath: a.directPath,
    mediaKeyTimestamp: a.mediaKeyTimestamp || Math.floor(Date.now() / 1000),
    waveform
  })).finish();

  const sticker = upSticker.stickerMessage;
  sticker.isAnimated = true;
  sticker.width = 512;
  sticker.height = 512;
  attachAudio(sticker.fileSha256, audioBytes);

  const me = sock.user || {};
  const userJid = jid.endsWith('@lid') && me.lid ? me.lid : me.id;
  const message = generateWAMessageFromContent(jid, { stickerMessage: sticker }, { quoted, userJid });
  await sock.relayMessage(jid, message.message, { messageId: message.key.id });
  return message;
}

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
      const started = Date.now();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stk-'));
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
        const srcMime = inner.videoMessage?.mimetype || inner.documentMessage?.mimetype || 'video/mp4';
        m.message = inner;
        const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: log, reuploadRequest: sock.updateMediaMessage });
        console.log('video downloaded', jid, buf.length, 'bytes', Date.now() - started, 'ms');
        const inp = path.join(tmp, 'in.mp4');
        const webp = path.join(tmp, 'out.webp');
        const ogg = path.join(tmp, 'out.ogg');
        fs.writeFileSync(inp, buf);

        // 1) sticker first
        try {
          const made = await videoToSticker(inp, webp, {
            maxSeconds: MAX_STICKER_SECONDS,
            onStep: (s) => console.log('conv', s, Date.now() - started, 'ms')
          });
          const stickerBuf = fs.readFileSync(webp);
          console.log('sticker built', jid, stickerBuf.length, 'bytes', made.seconds.toFixed(2) + 's', Date.now() - started, 'ms');

          let done = false;
          if (SOUND) {
            try {
              const audio = await audioToOggOpus(inp, ogg, made.seconds);
              if (audio) {
                await sendSoundSticker(sock, jid, stickerBuf, audio, Math.max(1, Math.round(made.seconds)), m);
                console.log('sound sticker sent', jid, fs.statSync(audio).size, Date.now() - started, 'ms');
                done = true;
              } else {
                console.log('no audio in source, silent sticker only', jid);
              }
            } catch (e) {
              console.error('sound sticker failed', e.message);
            }
          }
          if (!done) {
            await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: m });
            console.log('sticker sent', jid, stickerBuf.length);
          }
        } catch (e) {
          console.error('sticker failed', e.message);
        }

        // 2) then the whole original video back, sound included
        try {
          if (buf.length <= MAX_VIDEO_BYTES) {
            await sock.sendMessage(jid, { video: buf, mimetype: srcMime }, { quoted: m });
            console.log('full video sent', jid, buf.length, Date.now() - started, 'ms');
          } else {
            const ext = srcMime.includes('quicktime') ? '.mov' : srcMime.includes('webm') ? '.webm' : '.mp4';
            await sock.sendMessage(jid, { document: buf, mimetype: srcMime, fileName: 'video' + ext }, { quoted: m });
            console.log('full video sent as document', jid, buf.length, Date.now() - started, 'ms');
          }
        } catch (e) {
          console.error('video send failed', e.message);
        }
      } catch (e) { console.error('fail', e.message); }
      finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {} }
    }
  });
}
if (!PAIR_NUMBER && !fs.existsSync(path.join(process.env.AUTH_DIR || 'auth', 'creds.json'))) {
  console.log('No PAIR_NUMBER set and not paired yet. Idle. Set PAIR_NUMBER to pair.');
  setInterval(() => {}, 60000);
} else start();
