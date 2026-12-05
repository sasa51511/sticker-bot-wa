const { execFile } = require('child_process');
const fs = require('fs');
let ffmpegPath = 'ffmpeg';
if (!process.env.USE_SYSTEM_FFMPEG) { try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {} }
const MAX = 500 * 1024;
function run(args) {
  return new Promise((res, rej) => execFile(ffmpegPath, args, { maxBuffer: 1024 * 1024 * 64, encoding: 'buffer' }, (e, o, err) => e ? rej(new Error(err ? err.toString() : e.message)) : res(o)));
}
const CROP = "crop='min(iw,ih)':'min(iw,ih)',scale=512:512:flags=lanczos";

// square center crop -> 512x512, max 3s, animated webp, <500KB
async function videoToSticker(input, output) {
  const steps = [[15, 60], [12, 50], [10, 40], [8, 30], [8, 20]];
  for (const [fps, q] of steps) {
    await run(['-y', '-i', input, '-t', '3', '-an',
      '-vf', `${CROP},fps=${fps}`,
      '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', String(q), '-compression_level', '6',
      '-loop', '0', '-pix_fmt', 'yuva420p', output]);
    if (fs.statSync(output).size < MAX) return output;
  }
  throw new Error('too big');
}

// 3s of the video's own sound as mono Ogg/Opus, exactly as long as the sticker.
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

// square center crop -> 512x512 mp4, first 5s, keeps the original sound
async function videoToSoundClip(input, output) {
  const vf = `${CROP},fps=30`;
  try {
    await run(['-y', '-i', input, '-t', '5', '-map', '0:v:0', '-map', '0:a:0',
      '-vf', vf,
      '-c:v', 'libx264', '-profile:v', 'main', '-level', '3.1', '-pix_fmt', 'yuv420p', '-crf', '28', '-preset', 'veryfast',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '1',
      '-movflags', '+faststart', output]);
    if (fs.existsSync(output) && fs.statSync(output).size > 0) return output;
  } catch (e) { /* no audio stream, or encode failed */ }
  return null;
}

module.exports = { videoToSticker, audioToOggOpus, computeWaveform, videoToSoundClip };
if (require.main === module) videoToSticker(process.argv[2], process.argv[3]).then(() => console.log(fs.statSync(process.argv[3]).size));
