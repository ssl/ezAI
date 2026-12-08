import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { OpName } from '../../protocol/index.ts';
import { PREVIEW_MAX_BYTES } from '../src/core/server.ts';
import { createPreviews, PREVIEW_IDLE_MS, PREVIEW_MAX_AGE_MS } from '../src/modules/files.ts';
import { connect, RequestError, startTestDaemon, type TestClient, type TestDaemon } from './helpers.ts';

let td: TestDaemon;
let c: TestClient;
let root: string;
before(async () => {
  td = await startTestDaemon();
  root = join(td.home, 'ws');
  mkdirSync(join(root, 'sub'), { recursive: true });
  td.app.config.fileRoots = [root];
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

const code = async (op: OpName, params: object) => {
  try {
    await c.request(op, params);
    return 'ok';
  } catch (e) {
    if (e instanceof RequestError) return e.code;
    throw e;
  }
};

test('roots returns the real paths of the file roots', async () => {
  const r = await c.request('files.roots');
  assert.equal(r.length, 1);
  assert.ok(r[0]?.endsWith('/ws'));
});

test('a written file reads back the same in utf8 and base64, and missing parents are created', async () => {
  await c.request('files.write', { path: join(root, 'a/b/hello.txt'), content: 'héllo\nwereld' });
  const r = await c.request('files.read', { path: join(root, 'a/b/hello.txt') });
  assert.equal(r.content, 'héllo\nwereld');
  assert.equal(r.encoding, 'utf8');
  assert.equal(r.truncated, false);
  assert.equal(r.mime, 'text/plain');
  await c.request('files.write', { path: join(root, 'x.bin'), content: Buffer.from([1, 2, 0, 3]).toString('base64'), encoding: 'base64' });
  assert.deepEqual([...readFileSync(join(root, 'x.bin'))], [1, 2, 0, 3]);
  assert.ok(!readdirSync(root).some((n) => n.includes('ezai-tmp')));
});

test('write keeps the permissions of the file it replaces', async () => {
  const script = join(root, 'run.sh');
  writeFileSync(script, '#!/bin/sh\n');
  chmodSync(script, 0o750);
  await c.request('files.write', { path: script, content: '#!/bin/sh\necho hi\n' });
  assert.equal(readFileSync(script, 'utf8'), '#!/bin/sh\necho hi\n');
  assert.equal(statSync(script).mode & 0o777, 0o750);
});

test('list puts folders first and hides dotfiles unless showHidden is set', async () => {
  writeFileSync(join(root, '.hid'), 'x');
  writeFileSync(join(root, 'aaa.txt'), 'x');
  const l = await c.request('files.list', { path: root });
  assert.equal(l[0]?.type, 'dir');
  const firstFile = l.findIndex((e) => e.type === 'file');
  assert.ok(l.slice(firstFile).every((e) => e.type !== 'dir'));
  assert.ok(!l.some((e) => e.name === '.hid'));
  assert.ok((await c.request('files.list', { path: root, showHidden: true })).some((e) => e.name === '.hid'));
  const st = await c.request('files.stat', { path: join(root, 'aaa.txt') });
  assert.equal(st.type, 'file');
  assert.equal(st.size, 1);
});

test('an image is read as base64 and any other binary file as metadata only', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]);
  writeFileSync(join(root, 'p.png'), png);
  const img = await c.request('files.read', { path: join(root, 'p.png') });
  assert.equal(img.encoding, 'base64');
  assert.equal(img.mime, 'image/png');
  assert.equal(img.content, png.toString('base64'));
  const bin = await c.request('files.read', { path: join(root, 'x.bin') });
  assert.equal(bin.content, undefined);
  assert.equal(bin.encoding, 'base64');
  assert.equal(bin.size, 4);
  assert.equal(bin.mime, 'application/octet-stream');
});

test('a large file is truncated at 5 MB', async () => {
  writeFileSync(join(root, 'big.txt'), 'a'.repeat(5 * 1024 * 1024 + 10));
  const r = await c.request('files.read', { path: join(root, 'big.txt') });
  assert.equal(r.truncated, true);
  assert.equal(r.content?.length, 5 * 1024 * 1024);
});

test('a path that climbs out of the roots is forbidden', async () => {
  assert.equal(await code('files.read', { path: join(root, '../../etc/passwd') }), 'forbidden');
  assert.equal(await code('files.list', { path: join(root, 'sub/../..') }), 'forbidden');
  assert.equal(await code('files.write', { path: join(root, '../escape.txt'), content: 'x' }), 'forbidden');
  assert.equal(await code('files.read', { path: '/etc/hosts' }), 'forbidden');
  assert.equal(await code('files.read', { path: 'relative.txt' }), 'bad_request');
  assert.equal(await code('files.read', { path: join(root, 'nope.txt') }), 'not_found');
  assert.equal(existsSync(join(td.home, 'escape.txt')), false);
});

test('a symlink that leads out of the roots is forbidden', async () => {
  symlinkSync('/etc', join(root, 'etc-link'));
  symlinkSync('/etc/hosts', join(root, 'hosts-link'));
  assert.equal(await code('files.list', { path: join(root, 'etc-link') }), 'forbidden');
  assert.equal(await code('files.read', { path: join(root, 'etc-link/hosts') }), 'forbidden');
  assert.equal(await code('files.read', { path: join(root, 'hosts-link') }), 'forbidden');
  assert.equal(await code('files.write', { path: join(root, 'etc-link/new.txt'), content: 'x' }), 'forbidden');
  assert.equal(await code('files.mkdir', { path: join(root, 'etc-link/newdir') }), 'forbidden');
  const l = await c.request('files.list', { path: root });
  assert.equal(l.find((e) => e.name === 'etc-link')?.type, 'symlink');
});

test('rename works inside the roots, is forbidden outside and reports a conflict', async () => {
  writeFileSync(join(root, 'r1.txt'), 'one');
  writeFileSync(join(root, 'r2.txt'), 'two');
  await c.request('files.rename', { from: join(root, 'r1.txt'), to: join(root, 'sub/r1b.txt') });
  assert.equal(readFileSync(join(root, 'sub/r1b.txt'), 'utf8'), 'one');
  assert.equal(await code('files.rename', { from: join(root, 'r2.txt'), to: join(td.home, 'out.txt') }), 'forbidden');
  assert.equal(await code('files.rename', { from: join(root, 'r2.txt'), to: join(root, 'etc-link/out.txt') }), 'forbidden');
  assert.equal(await code('files.rename', { from: '/etc/hosts', to: join(root, 'h') }), 'forbidden');
  assert.equal(await code('files.rename', { from: join(root, 'r2.txt'), to: join(root, 'aaa.txt') }), 'conflict');
  assert.ok(existsSync(join(root, 'r2.txt')));
});

test('delete moves a file into .ezai-trash and refuses to delete a root', async () => {
  writeFileSync(join(root, 'del.txt'), 'bye');
  const r = await c.request('files.delete', { path: join(root, 'del.txt') });
  assert.equal(existsSync(join(root, 'del.txt')), false);
  assert.ok(r.trashedTo.includes('/.ezai-trash/') && r.trashedTo.endsWith('-del.txt'));
  assert.equal(readFileSync(r.trashedTo, 'utf8'), 'bye');
  assert.ok(readdirSync(join(root, '.ezai-trash')).some((n) => n.endsWith('-del.txt')));
  assert.equal(await code('files.delete', { path: root }), 'forbidden');
  await c.request('files.delete', { path: join(root, 'etc-link') });
  assert.ok(existsSync('/etc/hosts'));
  assert.equal(existsSync(join(root, 'etc-link')), false);
});

test('mkdir creates nested folders, and ~ expands to a home folder outside the roots', async () => {
  await c.request('files.mkdir', { path: join(root, 'm/n/o') });
  assert.ok(existsSync(join(root, 'm/n/o')));
  assert.equal(await code('files.list', { path: '~' }), 'forbidden');
});

test('preview: tokenised URL serves the file (sandboxed) and its siblings, nothing outside the folder', async () => {
  mkdirSync(join(root, 'mock'), { recursive: true });
  writeFileSync(join(root, 'mock/a.html'), '<h1>hi</h1><img src="logo.svg">');
  writeFileSync(join(root, 'mock/logo.svg'), '<svg/>');
  writeFileSync(join(root, 'secret.txt'), 'no');
  const { url } = await c.request('files.preview', { path: join(root, 'mock/a.html') });
  assert.match(url, /^\/preview\/[0-9a-f]{24}\/a\.html$/);
  const base = `http://127.0.0.1:${td.port}`;
  const page = await fetch(base + url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(page.headers.get('content-security-policy') ?? '', /^sandbox allow-scripts/);
  assert.equal(await page.text(), '<h1>hi</h1><img src="logo.svg">');
  assert.equal((await fetch(base + url.replace('a.html', 'logo.svg'))).status, 200);
  assert.equal((await fetch(base + url.replace('a.html', '..%2Fsecret.txt'))).status, 404);
  assert.equal((await fetch(`${base}/preview/${'0'.repeat(24)}/a.html`)).status, 404);
  assert.equal(await code('files.preview', { path: join(td.home, 'buiten.txt') }), 'forbidden');
  assert.equal(await code('files.preview', { path: join(root, 'missing.html') }), 'not_found'); // not an internal error
});

test('preview: a page token leaves out hidden files, and a token for anything else serves that file only', async () => {
  mkdirSync(join(root, 'site/.git'), { recursive: true });
  writeFileSync(join(root, 'site/index.html'), '<img src="pic.svg">');
  writeFileSync(join(root, 'site/pic.svg'), '<svg/>');
  writeFileSync(join(root, 'site/.env'), 'KEY=secret');
  writeFileSync(join(root, 'site/.git/config'), '[remote]');
  writeFileSync(join(root, 'site/.draft.html'), '<p>draft</p>');
  const base = `http://127.0.0.1:${td.port}`;
  const status = async (url: string) => (await fetch(base + url)).status;

  const page = (await c.request('files.preview', { path: join(root, 'site/index.html') })).url;
  assert.equal(await status(page.replace('index.html', 'pic.svg')), 200);
  assert.equal(await status(page.replace('index.html', '.env')), 404);
  assert.equal(await status(page.replace('index.html', '.git/config')), 404);

  const picture = (await c.request('files.preview', { path: join(root, 'site/pic.svg') })).url;
  assert.equal(await status(picture), 200);
  assert.equal(await status(picture.replace('pic.svg', 'index.html')), 404);

  // a hidden file that was itself opened is served
  const draft = (await c.request('files.preview', { path: join(root, 'site/.draft.html') })).url;
  assert.equal(await status(draft), 200);
});

test('preview: a file is streamed with its length, and one over the cap is refused', async () => {
  mkdirSync(join(root, 'big'), { recursive: true });
  writeFileSync(join(root, 'big/index.html'), 'x'.repeat(300_000));
  writeFileSync(join(root, 'big/empty.css'), '');
  // sparse: takes no disk space
  writeFileSync(join(root, 'big/huge.bin'), '');
  truncateSync(join(root, 'big/huge.bin'), PREVIEW_MAX_BYTES + 1);
  const { url } = await c.request('files.preview', { path: join(root, 'big/index.html') });
  const base = `http://127.0.0.1:${td.port}`;
  const page = await fetch(base + url);
  assert.equal(page.headers.get('content-length'), '300000');
  assert.equal((await page.text()).length, 300_000);
  const head = await fetch(base + url, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), '300000');
  assert.equal(await head.text(), '');
  const empty = await fetch(base + url.replace('index.html', 'empty.css'));
  assert.deepEqual([empty.status, await empty.text()], [200, '']);
  assert.equal((await fetch(base + url.replace('index.html', 'huge.bin'))).status, 413);
});

test('preview: a token expires an hour after its last use, and a day after it was made', async () => {
  mkdirSync(join(root, 'exp'), { recursive: true });
  const file = join(root, 'exp/a.html');
  writeFileSync(file, 'x');
  let now = 1_000_000;
  const previews = createPreviews(
    async (path) => ({ real: path }),
    () => now,
  );
  const served = async (token: string) => (await previews.read(token, 'a.html')) !== null;

  const idle = previews.open(file);
  now += PREVIEW_IDLE_MS - 1;
  assert.equal(await served(idle), true);
  // that use counts: the hour starts again
  now += PREVIEW_IDLE_MS - 1;
  assert.equal(await served(idle), true);
  now += PREVIEW_IDLE_MS;
  assert.equal(await served(idle), false);
  // and it stays gone
  now -= PREVIEW_IDLE_MS;
  assert.equal(await served(idle), false);

  const busy = previews.open(file);
  const made = now;
  while (now + PREVIEW_IDLE_MS / 2 < made + PREVIEW_MAX_AGE_MS) {
    now += PREVIEW_IDLE_MS / 2;
    assert.equal(await served(busy), true);
  }
  now = made + PREVIEW_MAX_AGE_MS;
  assert.equal(await served(busy), false);
});

test('resolve: the real path and kind of a file, relative paths searched like preview, confined to the roots', async () => {
  mkdirSync(join(root, 'proj/docs'), { recursive: true });
  writeFileSync(join(root, 'proj/docs/TODO.md'), '# todo\n');
  writeFileSync(join(root, 'proj/page.html'), '<p>hi</p>');
  writeFileSync(join(root, 'proj/shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]));
  writeFileSync(join(root, 'proj/doc.pdf'), '%PDF-1.4');
  writeFileSync(join(root, 'proj/blob.dat'), Buffer.from([1, 0, 2]));
  const [realRoot] = await c.request('files.roots');
  assert.ok(realRoot);
  const kind = async (name: string) => (await c.request('files.resolve', { path: join(root, 'proj', name) })).kind;

  const md = await c.request('files.resolve', { path: join(root, 'proj/docs/TODO.md') });
  assert.deepEqual(md, {
    path: join(realRoot, 'proj/docs/TODO.md'),
    kind: 'text',
    size: 7,
    mtime: statSync(join(root, 'proj/docs/TODO.md')).mtime.toISOString(),
  });
  assert.equal(await kind('page.html'), 'html');
  assert.equal(await kind('shot.png'), 'image');
  assert.equal(await kind('doc.pdf'), 'pdf');
  assert.equal(await kind('blob.dat'), 'binary');

  // relative, as a chat names it: in the session folder, else searched around the roots
  assert.equal((await c.request('files.resolve', { path: 'docs/TODO.md', cwd: join(root, 'proj') })).path, md.path);
  assert.equal((await c.request('files.resolve', { path: './docs/TODO.md' })).path, md.path);

  // as strict as preview: nothing outside the roots, not through a link either, and a folder is no file
  writeFileSync(join(td.home, 'outside.txt'), 'no');
  symlinkSync(join(td.home, 'outside.txt'), join(root, 'proj/leak.txt'));
  assert.equal(await code('files.resolve', { path: join(td.home, 'outside.txt') }), 'forbidden');
  assert.equal(await code('files.resolve', { path: join(root, 'proj/leak.txt') }), 'forbidden');
  assert.equal(await code('files.resolve', { path: join(root, 'proj/../../outside.txt') }), 'forbidden');
  assert.equal(await code('files.resolve', { path: '../outside.txt', cwd: root }), 'not_found');
  assert.equal(await code('files.resolve', { path: join(root, 'proj/nope.md') }), 'not_found');
  assert.equal(await code('files.resolve', { path: join(root, 'proj') }), 'bad_request');
});

test('read reports the version and whether the file can be written', async () => {
  const file = join(root, 'ro.txt');
  writeFileSync(file, 'x');
  const r = await c.request('files.read', { path: file });
  assert.equal(r.mtime, statSync(file).mtime.toISOString());
  assert.equal(r.writable, true);
  chmodSync(file, 0o444);
  assert.equal((await c.request('files.read', { path: file })).writable, false);
});

test('write with expectedMtime: refused with conflict when the file changed or vanished since it was read', async () => {
  const file = join(root, 'edit.txt');
  writeFileSync(file, 'one');
  const read = await c.request('files.read', { path: file });
  const saved = await c.request('files.write', { path: file, content: 'two', expectedMtime: read.mtime });
  assert.equal(saved.mtime, statSync(file).mtime.toISOString());
  // the answer carries the new version, so the next save of the same editor goes through
  await c.request('files.write', { path: file, content: 'three', expectedMtime: saved.mtime });

  // someone else writes the file: the stale version is refused and nothing is written
  writeFileSync(file, 'theirs');
  utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal(await code('files.write', { path: file, content: 'mine', expectedMtime: saved.mtime }), 'conflict');
  assert.equal(readFileSync(file, 'utf8'), 'theirs');
  assert.ok(!readdirSync(root).some((n) => n.includes('ezai-tmp')));
  // without expectedMtime the write overwrites
  await c.request('files.write', { path: file, content: 'mine' });
  assert.equal(readFileSync(file, 'utf8'), 'mine');

  rmSync(file);
  assert.equal(await code('files.write', { path: file, content: 'again', expectedMtime: saved.mtime }), 'conflict');
  assert.equal(existsSync(file), false);
});

const failure = async (op: OpName, params: object): Promise<RequestError> => {
  try {
    await c.request(op, params);
  } catch (e) {
    if (e instanceof RequestError) return e;
    throw e;
  }
  throw new Error(`${op} did not fail`);
};

test('rename says which of the two paths is wrong', async () => {
  writeFileSync(join(root, 'mv-src.txt'), 'x');
  writeFileSync(join(root, 'mv-file.txt'), 'x');
  // the target lies under something that is a file
  const to = join(root, 'mv-file.txt', 'inside', 'x.txt');
  const bad = await failure('files.rename', { from: join(root, 'mv-src.txt'), to });
  assert.equal(bad.code, 'bad_request');
  assert.ok(bad.message.includes(`${to}: wrong type`), bad.message);
  const gone = join(root, 'mv-nothing.txt');
  const missing = await failure('files.rename', { from: gone, to: join(root, 'mv-new.txt') });
  assert.equal(missing.code, 'not_found');
  assert.ok(missing.message.includes(`${gone}: not found`), missing.message);
});

test('an error of the file system is passed on by its code, without the real path Node puts in its text', async () => {
  const path = join(root, 'n'.repeat(300));
  const e = await failure('files.stat', { path });
  assert.equal(e.code, 'bad_request');
  assert.ok(e.message.endsWith(`${path}: name too long`), e.message);
  assert.ok(!e.message.includes('ENAMETOOLONG:'), e.message);
});
