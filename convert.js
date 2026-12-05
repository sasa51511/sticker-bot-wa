const { execFile } = require('child_process');
const fs = require('fs');
let ffmpegPath = 'ffmpeg';
if (!process.env.USE_SYSTEM_FFMPEG) { try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {} }
const MAX = 500 * 1024;
function run(args, timeoutMs = 60000) {
  return new Promise((res, rej) => execFile(ffmpegPath, args, { maxBuffer: 1024 * 1024 * 128, encoding: 'buffer', timeout: timeoutMs, killSignal: 'SIGKILL' }, (e, o, err) => e ? rej(new Error(err ? err.toString() : e.message)) : res(o)));
}
const CROP = "crop='min(iw,ih)':'min(iw,ih)',scale=512:512:flags=lanczos";

// length of the source in seconds (parsed from ffmpeg's banner, no ffprobe needed)
async function probeDuration(input) {
  let out = '';
  try { await run(['-i', input], 20000); } catch (e) { out = e.message || ''; }
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(out);
  if (!m) return null;
  return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
}

// Square center crop -> 512x512 animated WebP under 500KB.
// Decodes the source once into a small 512x512 12fps intermediate, then tries
// webp qualities against that; if nothing fits, the clip gets shorter.
// Returns { file, seconds } - seconds is what the audio track must match.
async function videoToSticker(input, output, { maxSeconds = 10, onStep = () => {} } = {}) {
  const src = await probeDuration(input);
  let d = Math.min(maxSeconds, src && src > 0 ? src : maxSeconds);
  const mid = `${output}.mid.mp4`;
  try {
    for (let round = 0; round < 2 && d > 1; round++) {
      onStep(`decode ${d.toFixed(2)}s`);
      try {
        await run(['-y', '-t', d.toFixed(3), '-i', input, '-vf', `${CROP},fps=12`, '-an',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', mid], 60000);
      } catch (e) { onStep('decode failed: ' + String(e.message).slice(0, 80)); d = d * 0.6; continue; }
      for (const [q, cl] of [[40, 4], [25, 4], [15, 4], [10, 3], [5, 2]]) {
        try {
          await run(['-y', '-i', mid, '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', String(q),
            '-compression_level', String(cl), '-loop', '0', '-pix_fmt', 'yuva420p', output], 20000);
        } catch (e) { onStep('webp failed q' + q + ': ' + String(e.message).slice(0, 60)); continue; }
        const size = fs.statSync(output).size;
        onStep(`webp q${q}/cl${cl} ${d.toFixed(2)}s ${size}b`);
        if (size < MAX) return { file: output, seconds: d };
      }
      d = d * 0.6;
    }
  } finally { fs.rmSync(mid, { force: true }); }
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
      '-ac', '1', '-c:a', 'pcm_s16le', '-t', seconds, wav], 60000);
  } catch (e) { fs.rmSync(wav, { force: true }); return null; }
  try {
    await run(['-y', '-i', wav, '-c:a', 'libopus', '-b:a', `${kbps}k`, '-map_metadata', '-1', output], 30000);
  } finally { fs.rmSync(wav, { force: true }); }
  return fs.existsSync(output) && fs.statSync(output).size > 0 ? output : null;
}

// 64 loudness bars (0-100) WhatsApp draws under the sticker
async function computeWaveform(file) {
  const pcm = await run(['-i', file, '-vn', '-f', 's16le', '-ac', '1', '-ar', '8000', '-'], 30000);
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
if (require.main === module) videoToSticker(process.argv[2], process.argv[3], { onStep: console.log }).then((r) => console.log(r.seconds.toFixed(2) + 's', fs.statSync(r.file).size));
