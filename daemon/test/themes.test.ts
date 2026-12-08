import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { loadThemes, parseTheme, resolveTheme } from '../src/modules/themes.ts';
import { connect, must, startTestDaemon, type TestClient, type TestDaemon } from './helpers.ts';

let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon();
  const dir = join(td.home, 'themes');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'mine.json'),
    JSON.stringify({ id: 'mine', name: 'Mine', mode: 'dark', extends: 'default-dark', tokens: { accent: '#ff0000' } }),
  );
  writeFileSync(
    join(dir, 'default-light.json'),
    JSON.stringify({ id: 'default-light', name: 'Light override', mode: 'light', tokens: { bg: '#fff' } }),
  );
  writeFileSync(
    join(dir, 'evil.json'),
    JSON.stringify({ id: 'evil', name: 'Evil', mode: 'dark', tokens: { accent: 'red; } body { display:none' } }),
  );
  writeFileSync(join(dir, 'broken.json'), '{nope');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

test('themes.list returns built-ins and user themes, skipping invalid ones', async () => {
  const list = await c.request('themes.list');
  const ids = list.map((t) => t.id);
  assert.ok(ids.includes('default-dark'));
  assert.ok(ids.includes('default-light'));
  assert.ok(ids.includes('mine'));
  assert.ok(!ids.includes('evil'));
  assert.equal(list.find((t) => t.id === 'mine')?.extends, 'default-dark');
});

test('themes.get resolves extends (child wins)', async () => {
  const t = await c.request('themes.get', { themeId: 'mine' });
  assert.equal(t.tokens.accent, '#ff0000');
  assert.equal(t.tokens.bg, 'oklch(22% 0.008 265)'); // inherited from default-dark
  assert.equal(t.mode, 'dark');
});

test('user theme overrides built-in with the same id', async () => {
  const t = await c.request('themes.get', { themeId: 'default-light' });
  assert.equal(t.name, 'Light override');
  assert.equal(t.tokens.bg, '#fff');
  assert.equal(t.tokens.radius, undefined);
});

test('themes.get answers not_found for an unknown or invalid theme and bad_request for a path', async () => {
  assert.equal((await c.raw('themes.get', { themeId: 'nope' })).error?.code, 'not_found');
  assert.equal((await c.raw('themes.get', { themeId: '../x' })).error?.code, 'bad_request');
  assert.equal((await c.raw('themes.get', { themeId: 'evil' })).error?.code, 'not_found');
});

test('parseTheme accepts a valid theme and rejects bad ids, modes, tokens and css paths', () => {
  const ok = { id: 'a-1', name: 'A', mode: 'light', tokens: { bg: '#fff' } };
  assert.equal(typeof parseTheme(ok), 'object');
  assert.equal(typeof parseTheme({ ...ok, id: 'A_1' }), 'string');
  assert.equal(typeof parseTheme({ ...ok, mode: 'blue' }), 'string');
  assert.equal(typeof parseTheme({ ...ok, tokens: { 'Bad Name': '#fff' } }), 'string');
  for (const v of ['a;b', 'a{b', 'a}b', 'a<b', 'a>b']) assert.equal(typeof parseTheme({ ...ok, tokens: { bg: v } }), 'string', v);
  assert.equal(typeof parseTheme({ ...ok, css: '../x.css' }), 'string');
  assert.equal(typeof parseTheme({ ...ok, css: 'https://x/y.css' }), 'string');
  assert.equal(typeof parseTheme({ ...ok, css: 'themes/a.css' }), 'object');
});

test('extends cycles and missing parents are safe', () => {
  const mk = (id: string, ext: string | undefined, tokens: Record<string, string>) => ({
    id,
    name: id,
    mode: 'dark' as const,
    ...(ext ? { extends: ext } : {}),
    tokens,
  });
  const all = new Map([
    ['a', mk('a', 'b', { x: '1', a: 'a' })],
    ['b', mk('b', 'a', { x: '2', b: 'b' })],
    ['c', mk('c', 'ghost', { c: 'c' })],
  ]);
  const a = must(resolveTheme(all, 'a'), 'theme a');
  assert.deepEqual(a.tokens, { x: '1', a: 'a', b: 'b' });
  assert.deepEqual(resolveTheme(all, 'c')?.tokens, { c: 'c' });
  assert.equal(resolveTheme(all, 'zzz'), null);
});

test('loadThemes reads custom dirs', () => {
  const m = loadThemes({ builtinDir: join(td.home, 'nope'), userDir: join(td.home, 'themes') });
  assert.ok(m.has('mine') && !m.has('default-dark'));
});
