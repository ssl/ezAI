import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import type { VoiceStatus } from '../../protocol/index.ts';
import { ffmpegArgs, transcriptText, whisperArgs } from '../src/lib/whisper.ts';
import { VOICE_LIMITS } from '../src/modules/voice.ts';
import { type FakeProvider, startFakeProvider } from './fakes/fake-provider.ts';
import { type FakeWhisperModels, startFakeWhisperModels } from './fakes/fake-whisper-models.ts';
import { connect, RequestError, startTestDaemon, type TestClient, type TestDaemon, tempDir, useFakeEngines } from './helpers.ts';

useFakeEngines();

const KEY = 'sk-voice-test-key-0123456789';
let td: TestDaemon;
let c: TestClient;
let models: FakeWhisperModels;
let fp: FakeProvider;
let log: string;
let apiId: string;
let anthropicId: string;
before(async () => {
  models = await startFakeWhisperModels({ base: 64 * 1024, small: 96 * 1024 });
  fp = await startFakeProvider({ key: KEY });
  log = join(tempDir('voice-log'), 'calls.jsonl');
  process.env.EZAI_FAKE_VOICE_LOG = log;
  td = await startTestDaemon(undefined, { engines: { whisper: { url: models.url, models: models.models } } });
  c = await connect(td);
  apiId = (await c.request('profiles.addApi', { preset: 'openai', label: 'Oai', baseUrl: `${fp.url}/v1`, key: KEY, models: ['gpt-x'] })).id;
  anthropicId = (await c.request('profiles.addApi', { preset: 'anthropic', label: 'Ant', baseUrl: fp.url, key: KEY, models: ['c'] })).id;
});
after(async () => {
  c.close();
  await td.stop();
  await models.close();
  await fp.close();
  delete process.env.EZAI_FAKE_VOICE_LOG;
});
afterEach(() => {
  models.corrupt = false;
  models.chunkDelayMs = 0;
});

const CHUNK = VOICE_LIMITS.chunk;
const voiceDir = () => join(td.home, 'voice');
const calls = (): Array<{ bin: string; args: string[] }> =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RequestError) return e.code;
    throw e;
  }
  return 'ok';
}

/** Sends `audio` in chunks as `client` and returns the text. */
async function transcribe(
  audio: Buffer,
  opts: { mediaType?: string; language?: string; client?: TestClient } = {},
): Promise<string | null> {
  const cl = opts.client ?? c;
  let r = await cl.request('voice.transcribe', {
    size: audio.length,
    mediaType: opts.mediaType ?? 'audio/webm;codecs=opus',
    ...(opts.language ? { language: opts.language } : {}),
    data: audio.subarray(0, CHUNK).toString('base64'),
  });
  while (r.received < audio.length)
    r = await cl.request('voice.transcribe', {
      id: r.id,
      offset: r.received,
      data: audio.subarray(r.received, r.received + CHUNK).toString('base64'),
    });
  return r.text;
}

async function downloaded(name: 'base' | 'small'): Promise<VoiceStatus> {
  await c.request('voice.download', { model: name });
  const e = await c.waitEvent('voice.updated', (e) => !!e.status.local.models.find((m) => m.name === name && m.installed));
  return e.status;
}

test('nothing is set up at first: no backend, not ready, and a recording is refused', async () => {
  const s = await c.request('voice.status');
  assert.equal(s.backend, null);
  assert.equal(s.ready, false);
  assert.deepEqual(
    s.local.models.map((m) => [m.name, m.size, m.installed]),
    [
      ['base', 64 * 1024, false],
      ['small', 96 * 1024, false],
    ],
  );
  assert.equal(await codeOf(transcribe(Buffer.from('hello'))), 'unavailable');
});

test('a model downloads through the redirect, is checked, and sits in the voice folder for this user only', async () => {
  const s = await downloaded('base');
  assert.ok(models.paths.includes('/ggml-base.bin') && models.paths.includes('/files/ggml-base.bin'));
  const file = join(voiceDir(), 'ggml-base.bin');
  assert.equal(statSync(file).size, 64 * 1024);
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.equal(s.local.error, null);
  assert.equal(s.ready, false, 'no backend chosen yet');
});

test('a download that does not match its hash is thrown away and says why', async () => {
  models.corrupt = true;
  await c.request('voice.download', { model: 'small' });
  const e = await c.waitEvent('voice.updated', (e) => e.status.local.error !== null);
  assert.match(e.status.local.error ?? '', /does not match/);
  assert.equal(e.status.local.models.find((m) => m.name === 'small')?.installed, false);
  assert.deepEqual(
    readdirSync(voiceDir()).filter((f) => f.includes('small')),
    [],
  );
});

test('removing a model that is downloading stops the download', async () => {
  models.chunkDelayMs = 20;
  const first = await c.request('voice.download', { model: 'small' });
  assert.equal(first.local.models.find((m) => m.name === 'small')?.received, 0);
  await c.waitEvent('voice.updated', (e) => (e.status.local.models.find((m) => m.name === 'small')?.received ?? 0) > 0);
  assert.equal(await codeOf(c.request('voice.download', { model: 'small' })), 'conflict');
  const s = await c.request('voice.remove', { model: 'small' });
  assert.equal(s.local.models.find((m) => m.name === 'small')?.received, undefined);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(
    readdirSync(voiceDir()).filter((f) => f.includes('small')),
    [],
  );
  assert.equal((await c.request('voice.status')).local.error, null, 'a stopped download is no failure');
});

test('local: the audio goes through ffmpeg and whisper-cli in chunks, in the language asked, and leaves no file behind', async () => {
  const s = await c.request('voice.set', { backend: 'local', model: 'base' });
  assert.equal(s.ready, true);
  const before = calls().length;
  const audio = Buffer.concat([Buffer.from('hello there'), Buffer.alloc(CHUNK + 10, ' ')]);
  assert.equal(await transcribe(audio, { language: 'nl' }), 'hello there');
  const [ffmpeg, whisper] = calls().slice(before);
  assert.equal(ffmpeg?.bin, 'ffmpeg');
  const input = ffmpeg?.args[ffmpeg.args.indexOf('-i') + 1] ?? '';
  const wav = ffmpeg?.args.at(-1) ?? '';
  assert.ok(input.startsWith(join(voiceDir(), 'tmp')) && input.endsWith('.webm'));
  assert.deepEqual(ffmpeg?.args, ffmpegArgs(input, wav, VOICE_LIMITS.seconds));
  assert.equal(whisper?.bin, 'whisper');
  assert.deepEqual(whisper?.args, whisperArgs(join(voiceDir(), 'ggml-base.bin'), wav, 'nl'));
  assert.deepEqual(readdirSync(join(voiceDir(), 'tmp')), []);
});

test('local: without a language whisper detects it; silence is empty text', async () => {
  const before = calls().length;
  assert.equal(await transcribe(Buffer.from('[silence]'), { mediaType: 'audio/ogg' }), '');
  const whisper = calls()
    .slice(before)
    .find((x) => x.bin === 'whisper');
  assert.equal(whisper?.args[whisper.args.indexOf('-l') + 1], 'auto');
});

test('local: the language set for speech applies when the recording names none', async () => {
  await c.request('voice.set', { language: 'nl' });
  try {
    assert.equal((await c.request('voice.status')).language, 'nl');
    const before = calls().length;
    await transcribe(Buffer.from('hello there'));
    const whisper = calls()
      .slice(before)
      .find((x) => x.bin === 'whisper');
    assert.equal(whisper?.args[whisper.args.indexOf('-l') + 1], 'nl');
    assert.equal(await codeOf(c.request('voice.set', { language: 'NL' })), 'bad_request');
  } finally {
    await c.request('voice.set', { language: '' });
  }
});

test('local: audio ffmpeg cannot read is bad_request, a whisper failure unavailable, and neither leaves a file', async () => {
  assert.equal(await codeOf(transcribe(Buffer.from('[bad]'))), 'bad_request');
  assert.equal(await codeOf(transcribe(Buffer.from('[fail]'))), 'unavailable');
  assert.deepEqual(readdirSync(join(voiceDir(), 'tmp')), []);
});

test('local: a missing whisper-cli or ffmpeg is shown and makes it not ready', async () => {
  const saved = process.env.EZAI_FFMPEG_BIN;
  process.env.EZAI_FFMPEG_BIN = join(td.home, 'no-ffmpeg');
  try {
    const s = await c.request('voice.status');
    assert.deepEqual([s.local.whisper, s.local.ffmpeg, s.ready], [true, false, false]);
    assert.equal(await codeOf(transcribe(Buffer.from('hi'))), 'unavailable');
  } finally {
    process.env.EZAI_FFMPEG_BIN = saved;
  }
  assert.equal((await c.request('voice.status')).ready, true);
});

test('limits: size, media type, language, chunk order, overflow, and a recording of another client', async () => {
  const start = (p: object) => c.request('voice.transcribe', { size: 10, mediaType: 'audio/webm', data: '', ...p });
  assert.equal(await codeOf(start({ size: VOICE_LIMITS.audio + 1 })), 'bad_request');
  assert.equal(await codeOf(start({ mediaType: 'text/plain' })), 'bad_request');
  assert.equal(await codeOf(start({ language: 'NL' })), 'bad_request');
  assert.equal(await codeOf(start({ offset: 3 })), 'bad_request');
  assert.equal(await codeOf(c.request('voice.transcribe', { data: '' })), 'bad_request');
  assert.equal(await codeOf(start({ data: Buffer.alloc(CHUNK + 3).toString('base64') })), 'bad_request');
  const r = await start({ data: Buffer.from('abc').toString('base64') });
  assert.deepEqual(r, { id: r.id, received: 3, text: null });
  assert.equal(await codeOf(c.request('voice.transcribe', { id: r.id, offset: 1, data: '' })), 'conflict');
  const other = await connect(td);
  try {
    assert.equal(await codeOf(other.request('voice.transcribe', { id: r.id, offset: 3, data: '' })), 'not_found');
  } finally {
    other.close();
  }
  assert.equal(
    await codeOf(c.request('voice.transcribe', { id: r.id, offset: 3, data: Buffer.alloc(8).toString('base64') })),
    'bad_request',
  );
  assert.equal(await codeOf(c.request('voice.transcribe', { id: r.id, offset: 3, data: '' })), 'not_found', 'an overflow drops it');
});

test('api: only an account on the OpenAI protocol can be picked', async () => {
  assert.equal(await codeOf(c.request('voice.set', { profileId: anthropicId })), 'bad_request');
  assert.equal(await codeOf(c.request('voice.set', { profileId: 'nobody' })), 'bad_request');
});

test('api: the audio goes to /audio/transcriptions with the key, the default model and the language', async () => {
  const s = await c.request('voice.set', { backend: 'api', profileId: apiId });
  assert.deepEqual([s.ready, s.api.profileId, s.api.model, s.api.defaultModel], [true, apiId, '', 'whisper-1']);
  assert.equal(
    await transcribe(Buffer.from('good morning'), { language: 'en', mediaType: 'audio/ogg;codecs=opus' }),
    'Heard: good morning',
  );
  const req = fp.requests.findLast((r) => r.path.endsWith('/audio/transcriptions'));
  assert.equal(req?.path, '/v1/audio/transcriptions');
  assert.equal(req?.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(req?.body, {
    file: { name: 'audio.ogg', type: 'audio/ogg', size: 12, text: 'good morning' },
    model: 'whisper-1',
    response_format: 'json',
    language: 'en',
  });
  const calledLocal = calls().length;
  await c.request('voice.set', { apiModel: ' gpt-4o-mini-transcribe ' });
  await transcribe(Buffer.from('again'));
  assert.equal(
    (fp.requests.findLast((r) => r.path.endsWith('/audio/transcriptions'))?.body as { model?: string } | undefined)?.model,
    'gpt-4o-mini-transcribe',
  );
  assert.equal(calls().length, calledLocal, 'nothing ran locally');
});

test('api: a rate limit is limit_reached, a refused file bad_request, a wrong key unavailable without the key in it', async () => {
  assert.equal(await codeOf(transcribe(Buffer.from('[429]'))), 'limit_reached');
  assert.equal(await codeOf(transcribe(Buffer.from('[400]'))), 'bad_request');
  fp.set({ key: 'another-key' });
  try {
    const err = await transcribe(Buffer.from('hi')).catch((e: unknown) => e);
    assert.ok(err instanceof RequestError);
    assert.equal(err.code, 'unavailable');
    assert.doesNotMatch(err.message, new RegExp(KEY));
  } finally {
    fp.set({ key: KEY });
  }
});

test('api: a redirect is refused, so the key and the audio go nowhere else', async () => {
  const elsewhere = await startFakeProvider();
  fp.set({ redirectTo: `${elsewhere.url}/v1/audio/transcriptions` });
  try {
    assert.equal(await codeOf(transcribe(Buffer.from('secret words'))), 'unavailable');
    assert.deepEqual(elsewhere.requests, []);
  } finally {
    fp.set({ redirectTo: null });
    await elsewhere.close();
  }
});

test('api: a removed account leaves the backend not ready', async () => {
  const extra = (await c.request('profiles.addApi', { preset: 'openai', label: 'Gone', baseUrl: `${fp.url}/v1`, key: KEY, models: ['g'] }))
    .id;
  await c.request('voice.set', { profileId: extra });
  await c.request('profiles.remove', { id: extra });
  const s = await c.request('voice.status');
  assert.deepEqual([s.ready, s.api.profileId], [false, null]);
  await c.request('voice.set', { profileId: apiId });
});

test('whisper-cli output becomes one line without the silence marks', () => {
  assert.equal(transcriptText(' Hello there.\n [BLANK_AUDIO]\n How are you?\n'), 'Hello there. How are you?');
  assert.equal(transcriptText('[BLANK_AUDIO]\n'), '');
});

test('a removed model is gone from disk and from the status', async () => {
  await c.request('voice.set', { backend: 'local' });
  assert.equal((await c.request('voice.status')).ready, true);
  const s = await c.request('voice.remove', { model: 'base' });
  assert.equal(existsSync(join(voiceDir(), 'ggml-base.bin')), false);
  assert.equal(s.ready, false);
  await downloaded('base');
});
