const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion, prepareWAMessageMedia, generateWAMessageFromContent, proto } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { videoToSticker, audioToOggOpus, computeWaveform, videoToSoundClip } = require('./convert');
const { attachAudio, installStickerAudioPatch } = require('./patch');
const log = pino({ level: 'warn' });
const PAIR_NUMBER = process.env.PAIR_NUMBER;
const SOUND = process.env.SEND_SOUND !== '0';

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
        const inp = path.join(tmp, 'in.mp4');
        const webp = path.join(tmp, 'out.webp');
        const ogg = path.join(tmp, 'out.ogg');
        const clip = path.join(tmp, 'clip.mp4');
        fs.writeFileSync(inp, buf);
        await videoToSticker(inp, webp);
        const stickerBuf = fs.readFileSync(webp);
        console.log('sticker built', jid, stickerBuf.length);

        let done = false;
        if (SOUND) {
          try {
            const audio = await audioToOggOpus(inp, ogg, 3);
            if (audio) {
              await sendSoundSticker(sock, jid, stickerBuf, audio, 3, m);
              console.log('sound sticker sent', jid, fs.statSync(audio).size);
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
          const mp4 = await videoToSoundClip(inp, clip);
          if (mp4) {
            await sock.sendMessage(jid, { video: fs.readFileSync(mp4), mimetype: 'video/mp4' }, { quoted: m });
            console.log('sound clip sent', jid, fs.statSync(mp4).size);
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
