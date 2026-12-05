'use strict';

/**
 * Sound stickers.
 *
 * A WhatsApp sticker with sound is a regular StickerMessage carrying a complete
 * AudioMessage in protobuf field 26. Baileys' generated schema has no such field,
 * so this wraps StickerMessage.encode and appends the pre-encoded audio bytes.
 *
 * Approach adapted from DavidRamirez206/whatsapp-sound-sticker-bot (MIT).
 */

const STICKER_AUDIO_FIELD = 26;
// protobuf tag: (26 << 3) | 2 = 210 (length-delimited)
const STICKER_AUDIO_TAG = (STICKER_AUDIO_FIELD << 3) | 2;
const PATCHED = Symbol.for('sound-sticker.encode-patched');
const TTL_MS = 60 * 60 * 1000;

const pending = new Map(); // fileSha256(base64) -> { bytes, at }

function keyOf(fileSha256) { return Buffer.from(fileSha256).toString('base64'); }

function attachAudio(fileSha256, audioMessageBytes) {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.at > TTL_MS) pending.delete(k);
  pending.set(keyOf(fileSha256), { bytes: audioMessageBytes, at: now });
}

function installStickerAudioPatch(proto) {
  const StickerMessage = proto.Message.StickerMessage;
  if (StickerMessage.encode[PATCHED]) return;
  const originalEncode = StickerMessage.encode;
  const patchedEncode = function (message, writer) {
    const result = originalEncode.call(this, message, writer);
    try {
      if (message && message.fileSha256) {
        const entry = pending.get(keyOf(message.fileSha256));
        if (entry) result.uint32(STICKER_AUDIO_TAG).bytes(entry.bytes);
      }
    } catch (e) { console.error('audio embed failed', e.message); }
    return result;
  };
  patchedEncode[PATCHED] = true;
  StickerMessage.encode = patchedEncode;
}

module.exports = { STICKER_AUDIO_FIELD, attachAudio, installStickerAudioPatch };
