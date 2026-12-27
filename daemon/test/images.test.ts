// Pictures: the engine and its models from a stand-in hub, the queue, the gallery, and the tools of Claude's sessions.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { ImageJob, ImageStatus, SessionMessage } from '../../protocol/index.ts';
import { engineBuild } from '../src/lib/image-engine.ts';
import { drawSize, imageInfo } from '../src/lib/image-size.ts';
import { unzipFlat } from '../src/lib/unzip.ts';
import { type FakeHub, startFakeHub, zipOf } from './fakes/fake-hub.ts';
import { connect, must, partText, startTestDaemon, type TestClient, type TestDaemon, tempDir, useFakeEngines, within } from './helpers.ts';

useFakeEngines();

let hub: FakeHub;
let td: TestDaemon;
let c: TestClient;
let work: string;
before(async () => {
  hub = await startFakeHub();
  td = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'a', label: 'Work', type: 'claude', color: 1, secretRef: 'keychain:ezai/img1' });
    },
    { engines: { images: { hub: hub.url, families: hub.families, build: hub.build } } },
  );
  await td.app.secrets.set('keychain:ezai/img1', 'dummy');
  work = join(td.home, 'work');
  mkdirSync(work);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
  await hub.close();
});

const settled = async (): Promise<ImageStatus> => {
  for (;;) {
    const s = await c.request('images.status');
    if (!s.download) return s;
    await new Promise((r) => setTimeout(r, 20));
  }
};
const ended = (id: string): Promise<ImageJob> =>
  c.waitEvent('images.job', (j) => j.id === id && ['done', 'failed', 'cancelled'].includes(j.state));
const make = async (p: object) => ended((await c.request('images.make', p)).id);
const requests = () =>
  readFileSync(join(td.home, 'images', 'requests.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

test('a build of the engine for Apple Silicon on macOS 26 and for 64-bit Linux, none elsewhere', () => {
  assert.match(must(engineBuild('darwin', 'arm64', '25.0.0')).url, /Darwin.*arm64\.zip$/);
  assert.equal(engineBuild('darwin', 'arm64', '24.6.0'), null);
  assert.equal(engineBuild('darwin', 'x64', '25.0.0'), null);
  assert.match(must(engineBuild('linux', 'x64', '6.8', true)).url, /vulkan\.zip$/);
  assert.match(must(engineBuild('linux', 'x64', '6.8', false)).url, /x86_64\.zip$/);
  assert.equal(engineBuild('win32', 'x64', '10'), null);
});

test('an archive gives only the wanted files with plain names; anything else is refused', async () => {
  const dir = tempDir('zip');
  const zip = join(dir, 'a.zip');
  writeFileSync(zip, zipOf({ one: 'first', two: 'second' }));
  assert.deepEqual(await unzipFlat(zip, dir, (n) => n === 'two'), ['two']);
  assert.equal(readFileSync(join(dir, 'two'), 'utf8'), 'second');
  assert.equal(existsSync(join(dir, 'one')), false);
  for (const name of ['../out', 'sub/x', '.hidden']) {
    writeFileSync(zip, zipOf({ [name]: 'x' }));
    await assert.rejects(
      unzipFlat(zip, dir, () => true),
      /unexpected/,
      name,
    );
  }
  writeFileSync(zip, 'no zip at all, but long enough to look for the end of one');
  await assert.rejects(
    unzipFlat(zip, dir, () => true),
    /not a zip/,
  );
});

test('the size of a PNG, JPEG and WebP comes from their first bytes, and a changed picture keeps its shape', () => {
  const png = Buffer.alloc(40);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  assert.deepEqual(imageInfo(png), { type: 'image/png', width: 640, height: 480 });
  const jpeg = Buffer.concat([Buffer.from('ffd8ffe00004abcdffc0001108', 'hex'), Buffer.from('01e00280', 'hex'), Buffer.alloc(20)]);
  assert.deepEqual(imageInfo(jpeg), { type: 'image/jpeg', width: 640, height: 480 });
  const webp = Buffer.alloc(40);
  webp.write('RIFF', 0, 'latin1');
  webp.write('WEBPVP8X', 8, 'latin1');
  webp.writeUIntLE(639, 24, 3);
  webp.writeUIntLE(479, 27, 3);
  assert.deepEqual(imageInfo(webp), { type: 'image/webp', width: 640, height: 480 });
  assert.equal(imageInfo(Buffer.from('GIF89a and then some more bytes of it')), null);
  assert.deepEqual(drawSize(4000, 3000), { width: 1184, height: 880 });
  assert.deepEqual(drawSize(100, 100), { width: 1024, height: 1024 });
});

test('without a model nothing is made, and Claude has no picture tools', async () => {
  const s = await c.request('images.status');
  assert.equal(s.engine, 'missing');
  assert.equal(s.model, null);
  assert.deepEqual(
    s.models.map((m) => [m.id, m.edits, m.installed, m.fit]),
    [
      ['paint', true, false, 'runs'],
      ['draw', false, false, 'runs'],
    ],
  );
  await assert.rejects(c.request('images.make', { prompt: 'x' }), { code: 'unavailable' });
  assert.equal(td.app.service('images').enabled(), false);
});

test('a download can be stopped, and one that does not match leaves nothing', async () => {
  hub.chunkDelayMs = 50;
  await c.request('images.install', { id: 'paint' });
  await c.waitEvent('images.updated', (e) => (e.status.download?.received ?? 0) > 0);
  await assert.rejects(c.request('images.install', { id: 'draw' }), { code: 'conflict' });
  assert.equal((await c.request('images.stopInstall')).download, null);
  hub.chunkDelayMs = 0;
  hub.corrupt = true;
  await c.request('images.install', { id: 'paint' });
  const s = await settled();
  hub.corrupt = false;
  assert.match(must(s.error), /does not match/);
  assert.equal(s.engine, 'missing');
  assert.deepEqual(readdirSync(join(td.home, 'images', 'engine')), []);
});

test('installing brings the engine and the parts, a second model only what is new, and shared parts stay until the last', async () => {
  const total = (await c.request('images.install', { id: 'paint' })).download?.total;
  assert.equal(total, hub.build.size + 416 * 1024);
  const s = await settled();
  assert.equal(s.error, null);
  assert.equal(s.engine, 'ready');
  assert.equal(s.model, 'paint');
  assert.equal(existsSync(join(td.home, 'images', 'engine', 'engine.zip')), false);
  assert.equal((await c.request('images.install', { id: 'draw' })).download?.total, 300 * 1024);
  assert.equal((await settled()).model, 'paint', 'the first stays the one in use');
  assert.equal((await c.request('images.set', { model: 'draw' })).model, 'draw');
  const after = await c.request('images.remove', { id: 'draw' });
  assert.equal(after.model, 'paint');
  assert.equal(after.models.find((m) => m.id === 'paint')?.installed, true);
  await assert.rejects(c.request('images.set', { model: 'draw' }), { code: 'bad_request' });
});

test('a picture: its steps with a preview, then the picture, in the gallery and whole', async () => {
  const job = await c.request('images.make', { prompt: '  a red boat ', width: 1216, height: 832, seed: 7 });
  assert.equal(job.state, 'queued');
  const done = await ended(job.id);
  assert.equal(done.preview, undefined);
  const p = must(done.picture);
  assert.deepEqual([p.id, p.prompt, p.model, p.width, p.height, p.edited], [job.id, 'a red boat', 'Paint', 1216, 832, false]);
  const steps = c.eventsOf('images.job', (j) => j.id === job.id && j.state === 'drawing');
  assert.ok(steps.length >= 2 && steps.every((j) => j.steps === 4 && j.preview));
  const sent = requests().at(-1);
  assert.deepEqual([sent.model.recipe, sent.seed, sent.width, sent.refs], ['paint', 7, 1216, 0]);
  assert.match(sent.model.models.diffusion_model, /^diffusion_models\/[0-9a-f]{12}-paint-Q4_K_M\.gguf$/);
  const whole = await c.request('images.get', { id: job.id });
  assert.equal(imageInfo(Buffer.from(whole.data, 'base64'))?.width, 1216);
  assert.deepEqual((await c.request('images.list')).pictures, [p]);
});

test('a change starts from a picture that is there or one that is sent, at its own shape', async () => {
  const from = must((await c.request('images.list')).pictures[0]);
  const changed = must((await make({ prompt: 'make it blue', from: from.id })).picture);
  assert.equal(changed.edited, true);
  assert.deepEqual([changed.width, changed.height], [1232, 848]);
  assert.equal(requests().at(-1).refs, 1);
  const { data } = await c.request('images.get', { id: from.id });
  assert.equal(must((await make({ prompt: 'and now green', source: data })).picture).edited, true);
  await assert.rejects(c.request('images.make', { prompt: 'x', source: Buffer.from('not a picture').toString('base64') }), {
    code: 'bad_request',
  });
  await assert.rejects(c.request('images.make', { prompt: 'x', from: '../../token' }), { code: 'not_found' });
});

test('pictures wait their turn; a waiting one and a running one can be cancelled', async () => {
  const slow = await c.request('images.make', { prompt: 'one [slow]' });
  const next = await c.request('images.make', { prompt: 'two' });
  await c.waitEvent('images.job', (j) => j.id === slow.id && j.state === 'drawing');
  assert.deepEqual(
    (await c.request('images.list')).jobs.map((j) => [j.id, j.state]),
    [
      [slow.id, 'drawing'],
      [next.id, 'queued'],
    ],
  );
  await c.request('images.cancel', { id: next.id });
  assert.equal((await ended(next.id)).state, 'cancelled');
  await c.request('images.cancel', { id: slow.id });
  assert.equal((await ended(slow.id)).state, 'cancelled');
  await assert.rejects(c.request('images.cancel', { id: slow.id }), { code: 'not_found' });
});

test('a failure says why, also when the engine dies, and the next picture works', async () => {
  assert.match(must((await make({ prompt: 'x [fail]' })).error), /empty results/);
  assert.match(must((await make({ prompt: 'x [crash]' })).error), /out of memory/);
  assert.equal((await make({ prompt: 'again' })).state, 'done');
});

test('a variant from Hugging Face takes the other parts of its family; other repositories are refused', async () => {
  const total = (await c.request('images.add', { repo: 'acme/paint-GGUF', file: 'paint-Q8_0.gguf' })).download?.total;
  assert.equal(total, 500 * 1024);
  const s = await settled();
  const own = must(s.models.find((m) => m.main === 'acme/paint-GGUF/paint-Q8_0.gguf'));
  assert.deepEqual([own.name, own.installed, own.edits, own.license], ['paint-Q8_0', true, true, 'apache-2.0']);
  assert.equal(must((await make({ prompt: 'x', model: own.id })).picture).model, 'paint-Q8_0');
  assert.equal((await c.request('images.remove', { id: own.id })).models.length, 2);
  hub.chunkDelayMs = 50;
  await c.request('images.add', { repo: 'acme/paint-GGUF', file: 'paint-Q8_0.gguf' });
  assert.equal((await c.request('images.stopInstall')).models.length, 2, 'one that was stopped does not stay in the list');
  hub.breakNext = 1;
  await c.request('images.add', { repo: 'acme/paint-GGUF', file: 'paint-Q8_0.gguf' });
  const again = await settled();
  hub.chunkDelayMs = 0;
  assert.equal(again.error, null);
  assert.ok(
    hub.asked.some((a) => /paint-Q8_0\.gguf from \d+$/.test(a)),
    'a broken download goes on where it was',
  );
  await c.request('images.remove', { id: own.id });
  await assert.rejects(c.request('images.add', { repo: 'acme/chat-GGUF', file: 'chat-Q8_0.gguf' }), { code: 'bad_request' });
  await assert.rejects(c.request('images.add', { repo: 'acme/paint-GGUF', file: 'mmproj-paint-F16.gguf' }), { code: 'not_found' });
});

test('deleting removes the picture and its file', async () => {
  const p = must((await c.request('images.list')).pictures[0]);
  await c.request('images.delete', { id: p.id });
  await c.waitEvent('images.deleted', (e) => e.id === p.id);
  assert.equal(existsSync(join(td.home, 'images', 'pictures', `${p.id}.webp`)), false);
  await assert.rejects(c.request('images.get', { id: p.id }), { code: 'not_found' });
});

/** What a picture tool answers in a Claude session. */
async function tool(name: string, args: object): Promise<{ text: string; images: number }> {
  const s = await c.request('sessions.create', {
    kind: 'code',
    profileId: 'a',
    cwd: work,
    prompt: `[image ${name} ${JSON.stringify(args)}]`,
  });
  await within(td.app.service('sessions').wait(s.id), 20_000, 'the turn');
  const parts = ((await c.request('sessions.get', { id: s.id })).messages as SessionMessage[]).flatMap((m) => m.parts);
  assert.equal(c.eventsOf('session.approval', (e) => e.sid === s.id).length, 0, 'nothing is asked');
  const result = must(parts.find((p) => p.type === 'tool_result'));
  return {
    text: partText(parts.filter((p) => p.type === 'text').at(-1)),
    images: result.type === 'tool_result' ? (result.images?.length ?? 0) : 0,
  };
}

test("Claude makes a picture and changes one of the session's folder, never a file outside it", async () => {
  const made = await tool('make', { prompt: 'a logo', width: 512, height: 512 });
  assert.equal(made.images, 1);
  const file = must(/(\/\S+\.webp) \(512x512/.exec(made.text)?.[1]);
  writeFileSync(join(work, 'photo.webp'), readFileSync(file));
  assert.equal((await tool('edit', { prompt: 'greyer', path: 'photo.webp' })).images, 1);
  assert.equal((await tool('edit', { prompt: 'greyer', path: file })).images, 1);
  symlinkSync(join(td.home, 'token'), join(work, 'link.png'));
  for (const path of ['../token', join(td.home, 'token'), 'link.png'])
    assert.match((await tool('edit', { prompt: 'x', path })).text, /must be in the working folder/, path);
  assert.match((await tool('edit', { prompt: 'x', path: 'none.png' })).text, /there is no file/);
  assert.match((await tool('make', { prompt: 'x', width: 9000 })).text, /bad arguments/);
});

test('the switch takes the tools from Claude', async () => {
  assert.equal((await c.request('images.set', { sessions: false })).sessions, false);
  assert.match((await tool('make', { prompt: 'x' })).text, /No such tool/);
  await c.request('images.set', { sessions: true });
});
