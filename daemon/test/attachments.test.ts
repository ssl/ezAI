import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import { safeName, UPLOAD_LIMITS, Uploads } from '../src/modules/sessions/uploads.ts';
import { filesAsText, INLINE_MAX } from '../src/sessions/attachments.ts';
import { sdkExtras } from '../src/sessions/claude-sdk-mapping.ts';
import { connect, must, partText, startTestDaemon, type TestClient, type TestDaemon, tempDir, useFakeEngines, within } from './helpers.ts';

useFakeEngines({ chat: true });

let td: TestDaemon;
let c: TestClient;
let cwd: string;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/test1' });
  });
  await td.app.secrets.set('keychain:ezai/test1', 'dummy-1');
  cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

const CHUNK = UPLOAD_LIMITS.chunk;
async function upload(name: string, data: Buffer, mediaType?: string): Promise<string> {
  let r = await c.request('sessions.upload', {
    name,
    size: data.length,
    ...(mediaType ? { mediaType } : {}),
    data: data.subarray(0, CHUNK).toString('base64'),
  });
  while (r.received < data.length)
    r = await c.request('sessions.upload', {
      id: r.id,
      offset: r.received,
      data: data.subarray(r.received, r.received + CHUNK).toString('base64'),
    });
  return r.id;
}
const idle = async (sid: string) => {
  assert.equal((await within(td.app.service('sessions').wait(sid), 15_000, `turn of ${sid}`)).status, 'idle');
};
const fileParts = (m: SessionMessage | undefined) => (m?.parts ?? []).filter((p) => p.type === 'file');
const reply = async (sid: string) => partText((await c.request('sessions.get', { id: sid })).messages.at(-1)?.parts[0]);

test('a file goes up in chunks, moves into the folder of its session, and the engine gets its path', async () => {
  const data = Buffer.concat([Buffer.alloc(CHUNK + 1000, 'x'), Buffer.from('end')]);
  const id = await upload('report.txt', data, 'text/plain');
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'read this', attachments: [id] });
  await idle(s.id);
  const dir = join(td.home, 'attachments', s.id);
  const path = join(dir, 'report.txt');
  const [user] = (await c.request('sessions.get', { id: s.id })).messages;
  assert.deepEqual(fileParts(user), [{ type: 'file', name: 'report.txt', path, size: data.length, mediaType: 'text/plain' }]);
  assert.equal(partText(user?.parts.at(-1)), 'read this');
  assert.ok(readFileSync(path).equals(data));
  assert.equal(await reply(s.id), `Echo: read this\n\nAttached files:\n- ${path}`);
  assert.deepEqual(readdirSync(join(td.home, 'attachments', '.staging')), []);

  // an upload goes with one message only
  assert.equal((await c.raw('sessions.send', { id: s.id, prompt: 'again', attachments: [id] })).error?.code, 'not_found');
  // the same name again gets a name of its own; a message of files alone is fine
  await c.request('sessions.send', { id: s.id, prompt: '', attachments: [await upload('report.txt', Buffer.from('second'))] });
  await idle(s.id);
  const second = (await c.request('sessions.get', { id: s.id })).messages.at(-2);
  assert.equal(fileParts(second)[0]?.path, join(dir, 'report (2).txt'));
  assert.equal(fileParts(second)[0]?.mediaType, 'application/octet-stream');
  assert.equal(readFileSync(join(dir, 'report (2).txt'), 'utf8'), 'second');

  await c.request('sessions.delete', { id: s.id });
  assert.equal(existsSync(dir), false);
});

test('a session of files alone is named after the first; a name cannot leave the folder', async () => {
  const id = await upload('../../../etc/passwd', Buffer.from('root'));
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: '', attachments: [id] });
  assert.equal(s.title, 'passwd');
  await idle(s.id);
  const [user] = (await c.request('sessions.get', { id: s.id })).messages;
  assert.equal(fileParts(user)[0]?.path, join(td.home, 'attachments', s.id, 'passwd'));
});

test('safeName keeps a plain file name and nothing that leads elsewhere', () => {
  assert.equal(safeName('notes.md'), 'notes.md');
  assert.equal(safeName('a/b\\c.txt'), 'c.txt');
  assert.equal(safeName('..'), 'file');
  assert.equal(safeName('.env'), 'env');
  assert.equal(safeName('bad\u0000\u202ename.txt'), 'badname.txt');
  const long = safeName(`${'n'.repeat(300)}.pdf`);
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('.pdf'));
});

test('an upload refuses a file too large, a chunk too large, a wrong offset, data past its size and an unknown id', async () => {
  const big = await c.raw('sessions.upload', { name: 'big.bin', size: UPLOAD_LIMITS.file + 1, data: '' });
  assert.equal(big.error?.code, 'bad_request');
  assert.match(String(big.error?.message), /larger than 25 MB/);
  const chunk = await c.raw('sessions.upload', { name: 'x.bin', size: 10, data: Buffer.alloc(CHUNK + 3).toString('base64') });
  assert.equal(chunk.error?.code, 'bad_request');
  const r = await c.request('sessions.upload', { name: 'x.bin', size: 6, data: Buffer.from('abc').toString('base64') });
  assert.equal(r.received, 3);
  const wrong = await c.raw('sessions.upload', { id: r.id, offset: 1, data: Buffer.from('def').toString('base64') });
  assert.equal(wrong.error?.code, 'conflict');
  // not yet complete: no message takes it
  const early = await c.raw('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'x', attachments: [r.id] });
  assert.equal(early.error?.code, 'bad_request');
  const past = await c.raw('sessions.upload', { id: r.id, offset: 3, data: Buffer.from('defg').toString('base64') });
  assert.equal(past.error?.code, 'bad_request');
  assert.equal((await c.raw('sessions.upload', { id: r.id, offset: 3, data: '' })).error?.code, 'not_found');
  assert.equal((await c.raw('sessions.upload', { data: '' })).error?.code, 'bad_request');
});

test('the files of a message stay within their limits', async () => {
  const ids = await Promise.all(Array.from({ length: UPLOAD_LIMITS.files + 1 }, (_, i) => upload(`f${i}.txt`, Buffer.from('x'))));
  const many = await c.raw('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'x', attachments: ids });
  assert.equal(many.error?.code, 'bad_request');
  const one = must(ids[0]);
  assert.equal(
    (await c.raw('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'x', attachments: [one, one] })).error?.code,
    'bad_request',
  );
});

test('a chat gets a small text file in its message and refuses any other file; a refused message keeps its uploads', async () => {
  const text = await upload('notes.txt', Buffer.from('hello notes'));
  const binary = await upload('data.bin', Buffer.from([0, 1, 2, 3]));
  const large = await upload('large.txt', Buffer.alloc(INLINE_MAX + 1, 'a'));
  const before = (await c.request('sessions.list')).length;
  for (const id of [binary, large]) {
    const r = await c.raw('sessions.create', { kind: 'chat', profileId: 'local', model: 'm', prompt: 'look', attachments: [text, id] });
    assert.equal(r.error?.code, 'bad_request');
    assert.match(String(r.error?.message), /a chat takes text files/);
  }
  assert.equal((await c.request('sessions.list')).length, before);
  const s = await c.request('sessions.create', { kind: 'chat', profileId: 'local', model: 'm', prompt: 'look', attachments: [text] });
  await idle(s.id);
  assert.equal(await reply(s.id), 'Echo: look\n\n<file name="notes.txt">\nhello notes\n</file>');
  // what a chat refused, a code session takes
  const code = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'look', attachments: [binary, large] });
  await idle(code.id);
  assert.equal(fileParts((await c.request('sessions.get', { id: code.id })).messages[0]).length, 2);
});

test('a message the running engine cannot take in gives its files back for the next try', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: '[slow] wait' });
  await c.waitEvent('session.delta', (e) => e.sid === s.id);
  const id = await upload('later.txt', Buffer.from('later'));
  assert.equal((await c.raw('sessions.send', { id: s.id, prompt: 'now', attachments: [id] })).error?.code, 'conflict');
  assert.equal(existsSync(join(td.home, 'attachments', s.id, 'later.txt')), false);
  await idle(s.id);
  await c.request('sessions.send', { id: s.id, prompt: 'now', attachments: [id] });
  await idle(s.id);
  assert.equal(readFileSync(join(td.home, 'attachments', s.id, 'later.txt'), 'utf8'), 'later');
});

test('a code session may read the folder of its files: it exists before the engine starts, and Claude Code gets it', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'plain' });
  await idle(s.id);
  assert.ok(existsSync(join(td.home, 'attachments', s.id)));
  assert.deepEqual(sdkExtras({ effort: 'default', additionalDirectories: ['/x'], attachments: '/files' }), {
    additionalDirectories: ['/x', '/files'],
  });
  const chat = await c.request('sessions.create', { kind: 'chat', profileId: 'local', model: 'm', prompt: 'plain' });
  await idle(chat.id);
  assert.equal(existsSync(join(td.home, 'attachments', chat.id)), false);
});

test('history gives the engine each file as its path, or a chat its text', () => {
  const dir = tempDir('attach-history');
  const uploads = new Uploads(dir);
  const id = uploads.upload({ name: 'a.txt', size: 2, data: Buffer.from('hi').toString('base64') }).id;
  const { parts, undo } = uploads.move('s1', uploads.check([id], 'chat'));
  const path = join(dir, 's1', 'a.txt');
  const history: SessionMessage[] = [{ id: 'm', role: 'user', createdAt: '', parts: [...parts, { type: 'text', text: 'see' }] }];
  assert.equal(partText(filesAsText(history, 'code')[0]?.parts[0]), `see\n\nAttached files:\n- ${path}`);
  assert.equal(partText(filesAsText(history, 'chat')[0]?.parts[0]), 'see\n\n<file name="a.txt">\nhi\n</file>');
  // taken back: the upload can go with another message
  undo();
  assert.equal(existsSync(path), false);
  assert.equal(uploads.check([id], 'code').length, 1);
});
