import assert from 'node:assert/strict';
import test from 'node:test';
import { fresh, memoryStore } from './helpers.js';

/** @returns {Promise<typeof import('../../web/core/last-choices.js')>} a copy of its own per test: the module remembers what it read */
const load = () => fresh('../../web/core/last-choices.js');

test('nothing saved yet: an empty record with no models', async () => {
  const { loadLast } = await load();
  assert.deepEqual(await loadLast(memoryStore()), { models: {} });
});

test('only the one record is read', async () => {
  const { loadLast } = await load();
  const store = memoryStore({ 'ui.lastCwd': '/work', 'ui.lastProfile': 'p1', 'ui.lastModel': 'opus' });
  assert.deepEqual(await loadLast(store), { models: {} });
});

test('a model is remembered per account', async () => {
  const { loadLast, saveLast } = await load();
  const store = memoryStore();
  await saveLast(store, { profileId: 'p1', model: 'opus', mode: 'plan' });
  await saveLast(store, { profileId: 'p2', model: 'gpt' });
  await saveLast(store, { model: 'haiku' }); // no account given: the current one
  assert.deepEqual(await loadLast(store), { profileId: 'p2', mode: 'plan', models: { p1: 'opus', p2: 'haiku' } });
  assert.deepEqual(await store.get('ui.last'), { profileId: 'p2', mode: 'plan', models: { p1: 'opus', p2: 'haiku' } });
});

test('two saves right after each other both land', async () => {
  const { loadLast, saveLast } = await load();
  const store = memoryStore();
  await Promise.all([saveLast(store, { mode: 'ask' }), saveLast(store, { effort: 'high' })]);
  assert.deepEqual(await loadLast(store), { mode: 'ask', effort: 'high', models: {} });
  assert.deepEqual(await store.get('ui.last'), { mode: 'ask', effort: 'high', models: {} });
});

test('what loadLast returns is a copy: changing it does not change what is remembered', async () => {
  const { loadLast } = await load();
  const store = memoryStore({ 'ui.last': { profileId: 'p1', models: { p1: 'opus' } } });
  const a = await loadLast(store);
  a.models.p1 = 'changed';
  a.profileId = 'x';
  assert.deepEqual(await loadLast(store), { profileId: 'p1', models: { p1: 'opus' } });
});

test('a store that fails does not break the screen', async () => {
  const { loadLast, saveLast } = await load();
  const offline = async () => {
    throw new Error('offline');
  };
  /** @type {Store} */
  const broken = { get: offline, set: offline, delete: offline, list: offline };
  assert.deepEqual(await loadLast(broken), { models: {} });
  await saveLast(broken, { mode: 'plan' });
  assert.equal((await loadLast(broken)).mode, 'plan');
});

test('the session kind is remembered per account, next to its model', async () => {
  const { loadLast, saveLast } = await load();
  const store = memoryStore();
  await saveLast(store, { profileId: 'p1', kind: 'chat' });
  await saveLast(store, { profileId: 'p2', kind: 'code', model: 'gpt' });
  await saveLast(store, { profileId: 'p1', model: 'llama' });
  assert.deepEqual(await loadLast(store), { profileId: 'p1', models: { p1: 'llama', p2: 'gpt' }, kinds: { p1: 'chat', p2: 'code' } });
  const copy = await loadLast(store);
  if (copy.kinds) copy.kinds.p1 = 'code';
  assert.equal((await loadLast(store)).kinds?.p1, 'chat', 'a copy');
});
