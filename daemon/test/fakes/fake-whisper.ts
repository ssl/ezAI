// Stand-in for `whisper-cli` (EZAI_WHISPER_BIN). It reads the "WAV" fake-ffmpeg.ts wrote and prints the audio when it is
// plain text (`[silence]` prints what whisper.cpp prints for silence, `[fail]` fails), else `hello from whisper`. Each call
// is appended to EZAI_FAKE_VOICE_LOG as a JSON line.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.EZAI_FAKE_VOICE_LOG) appendFileSync(process.env.EZAI_FAKE_VOICE_LOG, `${JSON.stringify({ bin: 'whisper', args })}\n`);
const at = (flag: string) => args[args.indexOf(flag) + 1];
const model = at('-m');
const wav = at('-f');
if (!model || !existsSync(model)) {
  console.error(`whisper_init_from_file: failed to open '${model}'`);
  process.exit(1);
}
if (!wav || !args.includes('-nt') || !args.includes('-np')) {
  console.error('the stand-in needs -f, -nt and -np');
  process.exit(2);
}
const data = readFileSync(wav);
if (data.subarray(0, 4).toString() !== 'RIFF') {
  console.error(`${wav}: not a WAV file`);
  process.exit(1);
}
const audio = data.subarray(4);
const text = audio.toString('utf8');
if (text.includes('[fail]')) {
  console.error('whisper_full: failed to process audio');
  process.exit(1);
}
const plain = /^[\p{L}\p{N}\p{P}\p{Zs}]+$/u.test(text);
const delay = Number(process.env.EZAI_FAKE_WHISPER_MS) || 0;
setTimeout(() => {
  if (text.includes('[silence]')) console.log('[BLANK_AUDIO]');
  else console.log(` ${plain ? text.trim() : 'hello from whisper'}`);
}, delay);
