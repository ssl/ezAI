import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from '../../web/core/store.js';
import { createState, profileColorVar } from '../../web/core/ui.js';
import { fakeClient } from './helpers.js';

test('createState: set merges a patch or the result of a function, and tells subscribers until they leave', () => {
  const state = createState({ a: 1, b: 1 });
  /** @type {{ a: number, b: number }[]} */
  const seen = [];
  const off = state.subscribe((s) => seen.push(s));
  state.set({ a: 2 });
  state.set((s) => ({ b: s.a + 1 }));
  off();
  state.set({ a: 9 });
  assert.deepEqual(seen, [
    { a: 2, b: 1 },
    { a: 2, b: 3 },
  ]);
  assert.deepEqual(state.get(), { a: 9, b: 3 });
});

test('profileColorVar wraps any number onto the eight account colours', () => {
  assert.equal(profileColorVar(1), 'var(--ez-profile-1)');
  assert.equal(profileColorVar(8), 'var(--ez-profile-8)');
  assert.equal(profileColorVar(9), 'var(--ez-profile-1)');
  assert.equal(profileColorVar(0), 'var(--ez-profile-8)');
});

test('the browser store works without localStorage (private windows): values, deletes and prefixes', async () => {
  const store = createStore('browser', fakeClient());
  await store.set('ui.theme', { id: 'dark' });
  await store.set('ui.lang', 'nl');
  await store.set('other', 1);
  assert.deepEqual(await store.get('ui.theme'), { id: 'dark' });
  assert.equal(await store.get('missing'), null);
  assert.deepEqual(await store.list('ui.'), ['ui.lang', 'ui.theme']);
  await store.delete('ui.lang');
  assert.deepEqual(await store.list('ui.'), ['ui.theme']);
});

test('the daemon store speaks the store.* ops', async () => {
  /** @type {[string, object][]} */
  const calls = [];
  const client = fakeClient({
    reply: (op, params) => {
      calls.push([op, params]);
      return op === 'store.get' ? { value: 42 } : ['a'];
    },
  });
  const store = createStore('daemon', client);
  assert.equal(await store.get('k'), 42);
  await store.set('k', 1);
  assert.deepEqual(await store.list('p'), ['a']);
  assert.deepEqual(calls, [
    ['store.get', { key: 'k' }],
    ['store.set', { key: 'k', value: 1 }],
    ['store.list', { prefix: 'p' }],
  ]);
});

test('an unknown store kind is refused', () => {
  // web/config.json is not validated, so the kind may be anything
  /** @type {StoreKind} */
  const kind = JSON.parse('"cloud"');
  assert.throws(() => createStore(kind, fakeClient()), /unknown store/);
});
