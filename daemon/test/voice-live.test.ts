import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type LiveSpeechEvent, liveSpeechFor, macLiveSpeech } from '../src/lib/live-speech.ts';
import { VOICE_LIMITS } from '../src/modules/voice.ts';
import { type FakeLiveSpeech, fakeLiveSpeech } from './fakes/fake-live-speech.ts';
import { connect, RequestError, startTestDaemon, type TestClient, type TestDaemon, tempDir } from './helpers.ts';

let td: TestDaemon;
let c: TestClient;
let speech: FakeLiveSpeech;
before(async () => {
  speech = fakeLiveSpeech();
  td = await startTestDaemon(undefined, { engines: { liveSpeech: speech } });
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

/** Waits for a condition, never for a fixed time. */
async function until(done: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) throw new Error('the condition did not come true in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RequestError) return e.code;
    throw e;
  }
  return 'ok';
}
/** Half a second of audio: one word for the scripted recogniser. */
const word = Buffer.alloc(16_000).toString('base64');

test('a live stream sends the words while they are spoken, then the sentence when it is finished', async () => {
  speech.sentences = ['stop the scan', 'next one'];
  assert.equal((await c.request('voice.status')).live, true);
  const { id } = await c.request('voice.liveStart', { language: 'nl' });
  assert.equal(speech.starts.at(-1), 'nl-NL');
  await c.request('voice.liveAudio', { id, data: word });
  await c.request('voice.liveAudio', { id, data: word });
  await c.waitEvent('voice.live', (e) => e.id === id && e.text === 'stop the' && e.final === false);
  await c.request('voice.liveFinish', { id });
  await c.waitEvent('voice.live', (e) => e.id === id && e.text === 'stop the scan' && e.final === true);
  await c.waitEvent('voice.live', (e) => e.id === id && e.flushed === true);
  // the same stream goes on with the next sentence
  await c.request('voice.liveAudio', { id, data: word });
  await c.waitEvent('voice.live', (e) => e.id === id && e.text === 'next');
  await c.request('voice.liveStop', { id });
  const end = await c.waitEvent('voice.live', (e) => e.id === id && e.end === true);
  assert.equal(end.error, undefined);
  assert.equal(speech.streams.at(-1)?.closed, true);
  assert.equal(await codeOf(c.request('voice.liveAudio', { id, data: word })), 'not_found');
});

test('the language of Settings is used when the client names none, and a full locale goes through as it is', async () => {
  await c.request('voice.set', { language: 'de' });
  const a = await c.request('voice.liveStart', {});
  assert.equal(speech.starts.at(-1), 'de-DE');
  await c.request('voice.liveStop', { id: a.id });
  const b = await c.request('voice.liveStart', { language: 'nl-BE' });
  assert.equal(speech.starts.at(-1), 'nl-BE');
  await c.request('voice.liveStop', { id: b.id });
  assert.equal(await codeOf(c.request('voice.liveStart', { language: 'not a locale' })), 'bad_request');
  await c.request('voice.set', { language: '' });
});

test('only the client that started a stream feeds it, finishes it and hears it', async () => {
  const other = await connect(td);
  try {
    const { id } = await c.request('voice.liveStart', { language: 'en' });
    assert.equal(await codeOf(other.request('voice.liveAudio', { id, data: word })), 'not_found');
    assert.equal(await codeOf(other.request('voice.liveFinish', { id })), 'not_found');
    await other.request('voice.liveStop', { id });
    assert.equal(speech.streams.at(-1)?.closed, false, 'another client does not stop it');
    await c.request('voice.liveAudio', { id, data: word });
    await c.waitEvent('voice.live', (e) => e.id === id && e.text !== undefined);
    assert.deepEqual(
      other.eventsOf('voice.live', (e) => e.id === id),
      [],
    );
    await c.request('voice.liveStop', { id });
  } finally {
    other.close();
  }
});

test('a new stream of a client replaces its old one, and a stream ends with its client', async () => {
  const first = await c.request('voice.liveStart', { language: 'en' });
  const second = await c.request('voice.liveStart', { language: 'en' });
  await c.waitEvent('voice.live', (e) => e.id === first.id && e.end === true);
  assert.equal(speech.streams.at(-2)?.closed, true);
  await c.request('voice.liveStop', { id: second.id });

  const gone = await connect(td);
  await gone.request('voice.liveStart', { language: 'en' });
  const stream = speech.streams.at(-1);
  gone.close();
  await until(() => stream?.closed === true);
});

test('audio that comes in faster than speech ends the stream', async () => {
  const { id } = await c.request('voice.liveStart', { language: 'en' });
  const chunk = Buffer.alloc(VOICE_LIMITS.liveChunk).toString('base64');
  let code = 'ok';
  for (let i = 0; i < 10 && code === 'ok'; i++) code = await codeOf(c.request('voice.liveAudio', { id, data: chunk }));
  assert.equal(code, 'conflict');
  const end = await c.waitEvent('voice.live', (e) => e.id === id && e.end === true);
  assert.match(end.error ?? '', /faster/);
  assert.equal(await codeOf(c.request('voice.liveAudio', { id, data: word })), 'not_found');
});

test('no more streams than the limit, a recogniser that fails to start is unavailable, one that stops ends the stream', async () => {
  const clients = await Promise.all(Array.from({ length: VOICE_LIMITS.liveStreams }, () => connect(td)));
  try {
    for (const cl of clients) await cl.request('voice.liveStart', { language: 'en' });
    assert.equal(await codeOf(c.request('voice.liveStart', { language: 'en' })), 'conflict');
  } finally {
    for (const cl of clients) cl.close();
  }
  await until(() => speech.streams.every((s) => s.closed));
  speech.failNext = 'swiftc failed to build the live dictation helper';
  const err = await c.request('voice.liveStart', { language: 'en' }).catch((e: unknown) => e);
  assert.ok(err instanceof RequestError);
  assert.equal(err.code, 'unavailable');
  assert.match(err.message, /swiftc failed/);
  const { id } = await c.request('voice.liveStart', { language: 'en' });
  speech.streams.at(-1)?.end('the recogniser crashed');
  const end = await c.waitEvent('voice.live', (e) => e.id === id && e.end === true);
  assert.equal(end.error, 'the recogniser crashed');
});

test('a computer without live dictation says so', async () => {
  const plain = await startTestDaemon();
  const pc = await connect(plain);
  try {
    assert.equal((await pc.request('voice.status')).live, false);
    assert.equal(await codeOf(pc.request('voice.liveStart', { language: 'en' })), 'unavailable');
  } finally {
    pc.close();
    await plain.stop();
  }
  assert.equal(liveSpeechFor('linux', '6.8.0'), null);
  assert.equal(liveSpeechFor('darwin', '24.6.0'), null);
  assert.notEqual(liveSpeechFor('darwin', '25.0.0'), null);
});

test('the helper process: its lines become events, SIGUSR1 finishes a sentence, closing stdin ends it', async () => {
  const dir = tempDir('live-helper');
  const path = join(dir, 'helper');
  const script = fileURLToPath(new URL('./fakes/fake-live-helper.ts', import.meta.url));
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(path, 0o755);
  const speechMac = macLiveSpeech({ path });
  const events: LiveSpeechEvent[] = [];
  const stream = await speechMac.start('nl-NL', (e) => events.push(e));
  stream.write(Buffer.alloc(6400));
  await until(() => events.some((e) => e.type === 'text' && e.text === 'word1 word2' && !e.final));
  stream.finalize();
  await until(() => events.some((e) => e.type === 'flushed'));
  assert.ok(events.some((e) => e.type === 'text' && e.text === 'word1 word2' && e.final));
  stream.write(Buffer.alloc(3200));
  stream.close();
  await until(() => events.some((e) => e.type === 'end'));
  assert.deepEqual(events.at(-2), { type: 'text', text: 'word1', final: true });
  assert.deepEqual(events.at(-1), { type: 'end' });
  await assert.rejects(
    speechMac.start('xx-FAIL', () => {}),
    /unsupported locale xx-FAIL/,
  );
});
