const { execFile } = require('child_process');
const fs = require('fs');
let ffmpegPath = 'ffmpeg';
if (!process.env.USE_SYSTEM_FFMPEG) { try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {} }
const MAX = 500 * 1024;
function run(args) {
  return new Promise((res, rej) => execFile(ffmpegPath, args, { maxBuffer: 1024 * 1024 * 128, encoding: 'buffer' }, (e, o, err) => e ? rej(new Error(err ? err.toString() : e.message)) : res(o)));
}
const CROP = "crop='min(iw,ih)':'min(iw,ih)',scale=512:512:flags=lanczos";

// length of the source in seconds (parsed from ffmpeg's banner, no ffprobe needed)
async function probeDuration(input) {
  let out = '';
  try { await run(['-i', input]); } catch (e) { out = e.message || ''; }
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(out);
  if (!m) return null;
  return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
}

// square center crop -> 512x512 animated webp under 500KB.
// Uses the longest duration WhatsApp will play, shrinking only when the frame budget forces it.
// Returns { file, seconds } - seconds is what the audio track must match.
async function videoToSticker(input, output, { maxSeconds = 10 } = {}) {
  const src = await probeDuration(input);
  let d = Math.min(maxSeconds, src && src > 0 ? src : maxSeconds);
  const qualities = [[12, 55], [10, 40], [8, 25]];
  let lastErr = null;
  for (let round = 0; round < 3 && d > 1; round++) {
    for (const [fps, q] of qualities) {
      try {
        await run(['-y', '-i', input, '-t', d.toFixed(3), '-an',
          '-vf', `${CROP},fps=${fps}`,
          '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', String(q), '-compression_level', '6',
          '-loop', '0', '-pix_fmt', 'yuva420p', output]);
        if (fs.statSync(output).size < MAX) return { file: output, seconds: d };
      } catch (e) { lastErr = e; }
    }
    d = d * 0.6;
  }
  if (lastErr) throw lastErr;
  throw new Error('too big');
}

// `duration` seconds of the video's own sound as mono Ogg/Opus.
// returns output path, or null when the source has no audio track
async function audioToOggOpus(input, output, duration = 3, kbps = 32) {
  const seconds = Number(duration).toFixed(3);
  const wav = `${output}.wav`;
  try {
    await run(['-y', '-i', input, '-vn', '-map', '0:a:0',
      '-af', `aresample=48000:first_pts=0,apad=whole_dur=${seconds}`,
      '-ac', '1', '-c:a', 'pcm_s16le', '-t', seconds, wav]);
  } catch (e) { fs.rmSync(wav, { force: true }); return null; }
  try {
    await run(['-y', '-i', wav, '-c:a', 'libopus', '-b:a', `${kbps}k`, '-map_metadata', '-1', output]);
  } finally { fs.rmSync(wav, { force: true }); }
  return fs.existsSync(output) && fs.statSync(output).size > 0 ? output : null;
}

// 64 loudness bars (0-100) WhatsApp draws under the sticker
async function computeWaveform(file) {
  const pcm = await run(['-i', file, '-vn', '-f', 's16le', '-ac', '1', '-ar', '8000', '-']);
  const samples = Math.floor(pcm.length / 2);
  const bars = 64, levels = new Array(bars).fill(0);
  if (!samples) return Uint8Array.from(levels);
  const per = Math.max(1, Math.floor(samples / bars));
  for (let b = 0; b < bars; b++) {
    const from = b * per, to = Math.min(samples, from + per);
    let sum = 0;
    for (let i = from; i < to; i++) sum += Math.abs(pcm.readInt16LE(i * 2));
    levels[b] = to > from ? sum / (to - from) : 0;
  }
  const peak = Math.max(...levels) || 1;
  return Uint8Array.from(levels.map((v) => Math.round((v / peak) * 100)));
}

module.exports = { videoToSticker, audioToOggOpus, computeWaveform, probeDuration };
if (require.main === module) videoToSticker(process.argv[2], process.argv[3]).then((r) => console.log(r.seconds.toFixed(2) + 's', fs.statSync(r.file).size));
