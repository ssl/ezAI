// Settings › Folders: the list of fileRoots, checked, saved to config.json, and a missing default that says where to fix it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connect, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

let td: TestDaemon;
let c: TestClient;
let one: string;
let two: string;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/f1' });
  });
  await td.app.secrets.set('keychain:ezai/f1', 'dummy');
  one = join(td.home, 'one');
  two = join(td.home, 'two');
  mkdirSync(one);
  mkdirSync(two);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

const saved = () => JSON.parse(readFileSync(join(td.home, 'config.json'), 'utf8')).fileRoots;
const code = async (op: string, params: object) => (await c.raw(op, params)).error?.code;

test('folders: listed with whether they exist, changed only to folders that do', async () => {
  assert.deepEqual(await c.request('folders.get'), [{ path: td.home, abs: td.home, exists: true }]);

  const list = await c.request('folders.set', { roots: [`${one}/`, two, one] });
  assert.deepEqual(
    list.map((f) => [f.path, f.exists]),
    [
      [one, true],
      [two, true],
    ],
  );
  assert.deepEqual(saved(), [one, two]);
  // the files module follows at once (it lists real paths: /var is /private/var on macOS)
  assert.deepEqual(await c.request('files.roots'), [realpathSync(one), realpathSync(two)]);

  assert.equal(await code('folders.set', { roots: [] }), 'bad_request');
  assert.equal(await code('folders.set', { roots: ['relative/dir'] }), 'bad_request');
  assert.equal(await code('folders.set', { roots: [one, join(td.home, 'nope')] }), 'bad_request');
  assert.deepEqual(saved(), [one, two]);
});

test('folders: a missing one already in the list stays while others change, and can be created', async () => {
  const later = join(td.home, 'later');
  td.app.config.fileRoots = [later, one];
  const list = await c.request('folders.set', { roots: [later, one, two] });
  assert.deepEqual(
    list.map((f) => [f.path, f.exists]),
    [
      [later, false],
      [one, true],
      [two, true],
    ],
  );

  // a new session without a folder starts in the first, and says where to fix it
  const r = await c.raw('sessions.create', { kind: 'code', profileId: 'a', prompt: 'hi' });
  assert.equal(r.error?.code, 'not_found');
  assert.match(r.error?.message ?? '', /Settings, Folders/);
  assert.deepEqual(r.error?.details, { reason: 'no_folder', path: later });

  assert.equal(await code('folders.create', { path: join(td.home, 'elsewhere') }), 'bad_request');
  assert.equal(existsSync(join(td.home, 'elsewhere')), false);
  const created = await c.request('folders.create', { path: later });
  assert.equal(created[0]?.exists, true);
  assert.equal(existsSync(later), true);
});

test('folders: an account keeps no extra folder outside them', async () => {
  await c.request('folders.set', { roots: [one, two] });
  await c.request('profiles.update', { id: 'a', additionalDirectories: [two] });
  assert.equal(await code('folders.set', { roots: [one] }), 'conflict');
  await c.request('profiles.update', { id: 'a', additionalDirectories: [] });
  assert.deepEqual(
    (await c.request('folders.set', { roots: [one] })).map((f) => f.path),
    [one],
  );
});
