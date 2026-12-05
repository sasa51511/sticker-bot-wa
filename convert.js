const { execFile } = require('child_process');
const fs = require('fs');
let ffmpegPath = 'ffmpeg';
if (!process.env.USE_SYSTEM_FFMPEG) { try { ffmpegPath = require('ffmpeg-static') || 'ffmpeg'; } catch (e) {} }
const MAX = 500 * 1024;
function run(args) {
  return new Promise((res, rej) => execFile(ffmpegPath, args, { maxBuffer: 1024 * 1024 * 64 }, (e, o, err) => e ? rej(new Error(err || e.message)) : res()));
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
// square center crop -> 512x512 mp4, first 5s, keeps the original sound
// returns output path, or null when the source has no audio track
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
module.exports = { videoToSticker, videoToSoundClip };
if (require.main === module) videoToSticker(process.argv[2], process.argv[3]).then(() => console.log(fs.statSync(process.argv[3]).size));
