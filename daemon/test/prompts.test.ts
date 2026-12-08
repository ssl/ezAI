// Saved prompts: storage, names, scopes and limits. Expanding them is the app's (test/web/prompts.test.js).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PROMPT_LIMITS } from '../src/modules/prompts.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon } from './helpers.ts';

let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push(
      { id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/pr-a' },
      { id: 'b', label: 'B', type: 'claude', color: 2, secretRef: 'keychain:ezai/pr-b' },
    );
  });
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

async function clear() {
  for (const p of await c.request('prompts.list')) await c.request('prompts.delete', { id: p.id });
}

test('create, update and delete, each told with prompts.updated; listed by name', async () => {
  await clear();
  const review = await c.request('prompts.create', { name: '/review', description: ' Review a file ', text: 'Review $ARGUMENTS.' });
  assert.equal(review.name, 'review');
  assert.equal(review.description, 'Review a file');
  assert.equal(review.scope, 'all');
  await c.waitEvent('prompts.updated', (e) => e.prompts.some((p) => p.id === review.id));
  const alpha = await c.request('prompts.create', { name: 'alpha', text: 'A', scope: ['b'] });
  assert.equal(alpha.description, '');
  assert.deepEqual(alpha.scope, ['b']);
  assert.deepEqual(
    (await c.request('prompts.list')).map((p) => p.name),
    ['alpha', 'review'],
  );
  const renamed = await c.request('prompts.update', { id: review.id, name: 'check', scope: 'all' });
  assert.equal(renamed.name, 'check');
  assert.equal(renamed.text, 'Review $ARGUMENTS.');
  assert.equal(renamed.description, 'Review a file');
  // its own name is no clash
  assert.equal((await c.request('prompts.update', { id: review.id, name: 'check', text: 'New.' })).text, 'New.');
  await c.request('prompts.delete', { id: alpha.id });
  assert.equal((await c.raw('prompts.delete', { id: alpha.id })).error?.code, 'not_found');
  assert.equal((await c.raw('prompts.update', { id: alpha.id, text: 'x' })).error?.code, 'not_found');
  await clear();
});

test('names: a slug, unique, never one of the app commands; text not empty; scope of real accounts', async () => {
  await clear();
  await c.request('prompts.create', { name: 'taken', text: 'x' });
  const code = async (params: Record<string, unknown>) => (await c.raw('prompts.create', { text: 'x', ...params })).error?.code;
  assert.equal(await code({ name: 'taken' }), 'conflict');
  for (const name of ['Upper', 'with space', '-dash', 'a/b', '', 'x'.repeat(PROMPT_LIMITS.name + 1)])
    assert.equal(await code({ name }), 'bad_request', name);
  for (const name of ['clear', 'model', 'help']) assert.equal(await code({ name }), 'bad_request', name);
  assert.equal(await code({ name: 'ok', text: '  \n' }), 'bad_request');
  assert.equal(await code({ name: 'ok', scope: [] }), 'bad_request');
  assert.equal(await code({ name: 'ok', scope: ['nobody'] }), 'not_found');
  const other = await c.request('prompts.create', { name: 'other', text: 'x' });
  assert.equal((await c.raw('prompts.update', { id: other.id, name: 'taken' })).error?.code, 'conflict');
  assert.equal((await c.raw('prompts.create', { name: 'big', text: 'x'.repeat(PROMPT_LIMITS.text + 1) })).error?.code, 'bad_request');
  await clear();
});

test('a removed account leaves the scope of every prompt', async () => {
  await clear();
  const extra = await c.request('profiles.add', { type: 'chatgpt', label: 'gone' });
  const p = await c.request('prompts.create', { name: 'scoped', text: 'x', scope: ['a', extra.id] });
  await c.request('profiles.remove', { id: extra.id });
  const told = await c.waitEvent('prompts.updated', (e) =>
    e.prompts.some((x) => x.id === p.id && Array.isArray(x.scope) && x.scope.length === 1),
  );
  assert.deepEqual(told.prompts.find((x) => x.id === p.id)?.scope, ['a']);
  await clear();
});
