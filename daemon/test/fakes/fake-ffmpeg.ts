// Stand-in for `ffmpeg` (EZAI_FFMPEG_BIN): it only knows the conversion lib/whisper.ts asks for, and writes `RIFF` and the
// input as the "WAV". Input holding `[bad]` cannot be read. Each call is appended to EZAI_FAKE_VOICE_LOG as a JSON line.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.EZAI_FAKE_VOICE_LOG) appendFileSync(process.env.EZAI_FAKE_VOICE_LOG, `${JSON.stringify({ bin: 'ffmpeg', args })}\n`);
const at = (flag: string) => args[args.indexOf(flag) + 1];
const input = at('-i');
const output = args.at(-1);
if (!input || !output || at('-ar') !== '16000' || at('-ac') !== '1' || at('-c:a') !== 'pcm_s16le') {
  console.error('the stand-in only converts to 16 kHz mono 16-bit WAV');
  process.exit(2);
}
const audio = readFileSync(input);
if (audio.includes('[bad]')) {
  console.error(`${input}: Invalid data found when processing input`);
  process.exit(1);
}
writeFileSync(output, Buffer.concat([Buffer.from('RIFF'), audio]));
