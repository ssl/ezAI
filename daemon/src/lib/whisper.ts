// Speech to text for the voice button: whisper.cpp on this computer (`whisper-cli`, `ffmpeg` and a ggml model file), or an
// API account that offers OpenAI's `/audio/transcriptions`.
import { createHash } from 'node:crypto';
import { accessSync, constants, createWriteStream, renameSync, rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { pipeline } from 'node:stream/promises';
import type { VoiceModelName } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { type ApiTarget, redactKey } from './api-presets.ts';
import { findOnPath, searchPath } from './bin-path.ts';
import { errText } from './errors.ts';
import { isRecord, str } from './guards.ts';
import { assertModelServer } from './model-server.ts';
import { execRun, type Run } from './run.ts';

export interface WhisperModelFile {
  name: VoiceModelName;
  size: number;
  sha256: string;
}

/** The multilingual models of ggerganov/whisper.cpp on Hugging Face, with the size and hash the download must have. */
export const WHISPER_MODELS: readonly WhisperModelFile[] = [
  { name: 'base', size: 147_951_465, sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe' },
  { name: 'small', size: 487_601_967, sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b' },
  { name: 'medium', size: 1_533_763_059, sha256: '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208' },
  { name: 'large-v3-turbo', size: 1_624_555_275, sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69' },
  { name: 'large-v3', size: 3_095_033_483, sha256: '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2' },
];
export const WHISPER_MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

export const modelFileName = (name: VoiceModelName): string => `ggml-${name}.bin`;

/** `EZAI_WHISPER_BIN` or `EZAI_FFMPEG_BIN` when set (tests, unusual installs), else the PATH with the usual install folders. */
function bin(variable: string, name: string, env: NodeJS.ProcessEnv): string | null {
  const given = env[variable];
  if (!given) return findOnPath(name, searchPath(env.PATH));
  try {
    accessSync(given, constants.X_OK);
    return given;
  } catch {
    return null;
  }
}
export const whisperBin = (env = process.env): string | null => bin('EZAI_WHISPER_BIN', 'whisper-cli', env);
export const ffmpegBin = (env = process.env): string | null => bin('EZAI_FFMPEG_BIN', 'ffmpeg', env);

/** Any audio the browser recorded, cut at `seconds`, as the 16 kHz mono 16-bit WAV whisper.cpp reads. */
export const ffmpegArgs = (input: string, output: string, seconds: number): string[] => [
  '-nostdin',
  '-hide_banner',
  '-loglevel',
  'error',
  '-i',
  input,
  '-t',
  String(seconds),
  '-ar',
  '16000',
  '-ac',
  '1',
  '-c:a',
  'pcm_s16le',
  '-y',
  output,
];

/** Plain text on stdout: no timestamps, no progress or system lines. */
export const whisperArgs = (model: string, wav: string, language: string): string[] => [
  '-m',
  model,
  '-f',
  wav,
  '-l',
  language,
  '-t',
  String(Math.min(4, availableParallelism())),
  '-nt',
  '-np',
];

/** The lines whisper-cli printed as one text, without the marks it gives silence. */
export function transcriptText(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.replace(/\[BLANK_AUDIO\]/g, '').trim())
    .filter(Boolean)
    .join(' ');
}

const MINUTE = 60_000;
/** Converting takes seconds; transcribing five minutes of speech on a slow machine with the small model takes a few minutes. */
const FFMPEG_TIMEOUT_MS = MINUTE;
const WHISPER_TIMEOUT_MS = 5 * MINUTE;

/** Runs ffmpeg and whisper-cli on files in a private folder; the caller removes them. */
export async function transcribeLocal(
  o: { whisper: string; ffmpeg: string; model: string; input: string; wav: string; language: string; seconds: number },
  run: Run = execRun,
): Promise<string> {
  const conv = await run(o.ffmpeg, ffmpegArgs(o.input, o.wav, o.seconds), { timeoutMs: FFMPEG_TIMEOUT_MS });
  if (conv.code !== 0) throw new ProtoErr('bad_request', `ffmpeg could not read the audio: ${lastLine(conv.stderr)}`);
  const r = await run(o.whisper, whisperArgs(o.model, o.wav, o.language), { timeoutMs: WHISPER_TIMEOUT_MS });
  if (r.code !== 0) throw new ProtoErr('unavailable', `whisper-cli failed: ${lastLine(r.stderr)}`);
  return transcriptText(r.stdout);
}

const lastLine = (s: string): string => s.trim().split(/\r?\n/).at(-1)?.slice(0, 300) ?? '';

async function request(url: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
  const res = await fetch(url, { signal });
  if (!res.ok || !res.body) throw new Error(`the download answered ${res.status}`);
  return res.body;
}

/**
 * Downloads a model to `dest`, through `dest.part`, and keeps it only when its size and sha256 are the expected ones.
 * `onProgress` gets the bytes so far. `from` brings the bytes when a plain request is not enough.
 */
export async function downloadModel(
  url: string,
  dest: string,
  expected: { size: number; sha256: string },
  signal: AbortSignal,
  onProgress: (received: number) => void,
  from?: AsyncIterable<Uint8Array>,
): Promise<void> {
  const part = `${dest}.part`;
  try {
    const body = from ?? (await request(url, signal));
    const hash = createHash('sha256');
    let received = 0;
    async function* counted() {
      for await (const chunk of body) {
        received += chunk.length;
        if (received > expected.size) throw new Error('the download is larger than the model');
        hash.update(chunk);
        onProgress(received);
        yield chunk;
      }
    }
    await pipeline(counted(), createWriteStream(part, { mode: 0o600 }), { signal });
    if (received !== expected.size) throw new Error(`the download ended after ${received} of ${expected.size} bytes`);
    if (hash.digest('hex') !== expected.sha256) throw new Error('the download does not match the model it should be');
    renameSync(part, dest);
  } catch (e) {
    rmSync(part, { force: true });
    throw e;
  }
}

/** The model an account's preset transcribes with when none is set. */
export const defaultApiModel = (preset: string | undefined): string => (preset === 'groq' ? 'whisper-large-v3-turbo' : 'whisper-1');

const API_TIMEOUT_MS = 2 * MINUTE;

/** OpenAI's `POST {base}/audio/transcriptions`, multipart, answered with `{text}`. Errors as for a chat turn. */
export async function transcribeApi(
  t: ApiTarget,
  o: { audio: Buffer; mediaType: string; fileName: string; model: string; language: string | null },
): Promise<string> {
  const url = `${t.baseUrl}/audio/transcriptions`;
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(o.audio)], { type: o.mediaType }), o.fileName);
  form.append('model', o.model);
  form.append('response_format', 'json');
  if (o.language) form.append('language', o.language);
  const headers: Record<string, string> = t.key === null ? {} : { authorization: `Bearer ${t.key}` };
  const timeout = AbortSignal.timeout(API_TIMEOUT_MS);
  await assertModelServer(t.baseUrl, 'the transcription server');
  let res: Response;
  try {
    // a redirect could carry the key to another host
    res = await fetch(url, { method: 'POST', headers, body: form, redirect: 'error', signal: timeout });
  } catch (e) {
    const why = timeout.aborted ? 'no answer in time' : errText(isRecord(e) && e.cause ? e.cause : e);
    throw new ProtoErr('unavailable', redactKey(`could not reach ${new URL(url).host}: ${why}`, t.key));
  }
  const body = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {}
  if (!res.ok) {
    const msg = redactKey(providerMessage(parsed) ?? body.slice(0, 300), t.key);
    const code =
      res.status === 429 || res.status === 402
        ? 'limit_reached'
        : res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403
          ? 'bad_request'
          : 'unavailable';
    throw new ProtoErr(code, `the transcription server answered ${res.status}: ${msg}`);
  }
  const text = isRecord(parsed) ? str(parsed.text) : undefined;
  if (text === undefined) throw new ProtoErr('unavailable', 'the transcription server answered without text');
  return text.trim();
}

function providerMessage(o: unknown): string | undefined {
  if (!isRecord(o)) return undefined;
  return isRecord(o.error) ? str(o.error.message) : (str(o.error) ?? str(o.message) ?? str(o.detail));
}
