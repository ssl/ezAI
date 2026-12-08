// Memory blocks: storage, scopes and limits, and how every engine is told.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import { MEMORY_LIMITS, memoryText } from '../src/modules/memory.ts';
import { connect, must, partText, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines, within } from './helpers.ts';

useFakeEngines();
process.env.EZAI_FAKE_LOGIN_MS = '50';

let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push(
      { id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/mem-a' },
      { id: 'b', label: 'B', type: 'claude', color: 2, secretRef: 'keychain:ezai/mem-b' },
    );
  });
  await td.app.secrets.set('keychain:ezai/mem-a', 'dummy');
  await td.app.secrets.set('keychain:ezai/mem-b', 'dummy');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

async function clear(client = c) {
  for (const b of await client.request('memory.list')) await client.request('memory.delete', { id: b.id });
}
const textFor = (id: string) => td.app.service('memory').textFor(id);
const lastText = (messages: SessionMessage[]) =>
  partText(
    messages
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text')
      .at(-1),
  );
async function done(t: TestDaemon, sid: string, status = 'idle') {
  assert.equal((await within(t.app.service('sessions').wait(sid), 15_000, `turn of ${sid}`)).status, status);
}
async function reply(t: TestDaemon, client: TestClient, sid: string, prompt: string): Promise<string> {
  await client.request('sessions.send', { id: sid, prompt });
  await done(t, sid);
  return lastText((await client.request('sessions.get', { id: sid })).messages);
}

test('create, update, reorder and delete, each told with memory.updated', async () => {
  await clear();
  const one = await c.request('memory.create', { title: ' Commits ', text: 'Short messages.\nNever push.' });
  assert.equal(one.title, 'Commits');
  assert.equal(one.enabled, true);
  assert.equal(one.scope, 'all');
  assert.equal(one.order, 0);
  const told = await c.waitEvent('memory.updated', (e) => e.blocks.some((b) => b.id === one.id));
  assert.equal(told.blocks.length, 1);
  const two = await c.request('memory.create', { title: 'Style', text: 'Tabs.', enabled: false, scope: ['b'] });
  assert.equal(two.order, 1);
  assert.deepEqual(two.scope, ['b']);

  const off = await c.request('memory.update', { id: one.id, enabled: false, text: 'Short.' });
  assert.equal(off.enabled, false);
  assert.equal(off.text, 'Short.');
  assert.equal(off.title, 'Commits');
  assert.ok(off.updatedAt >= one.updatedAt);

  const order = await c.request('memory.reorder', { ids: [two.id, one.id] });
  assert.deepEqual(
    order.map((b) => [b.id, b.order]),
    [
      [two.id, 0],
      [one.id, 1],
    ],
  );
  assert.equal((await c.raw('memory.reorder', { ids: [two.id] })).error?.code, 'bad_request');
  assert.equal((await c.raw('memory.reorder', { ids: [two.id, two.id] })).error?.code, 'bad_request');

  await c.request('memory.delete', { id: two.id });
  assert.deepEqual(
    (await c.request('memory.list')).map((b) => b.id),
    [one.id],
  );
  assert.equal((await c.raw('memory.delete', { id: two.id })).error?.code, 'not_found');
  assert.equal((await c.raw('memory.update', { id: 'nope', title: 'x' })).error?.code, 'not_found');
});

test('scopes: all reaches accounts added later, a list only its accounts, unknown or empty lists are refused', async () => {
  await clear();
  await c.request('memory.create', { title: 'Everyone', text: 'Be brief.' });
  await c.request('memory.create', { title: 'Only B', text: 'Use tabs.', scope: ['b'] });
  await c.request('memory.create', { title: 'Off', text: 'Never shown.', enabled: false });
  assert.equal(textFor('a'), 'Memory from ezAI (set by the user):\n\n## Everyone\nBe brief.');
  assert.equal(textFor('b'), 'Memory from ezAI (set by the user):\n\n## Everyone\nBe brief.\n\n## Only B\nUse tabs.');
  const later = await c.request('profiles.add', { type: 'ollama', label: 'Later' });
  assert.match(must(textFor(later.id)), /## Everyone\nBe brief\.$/);
  assert.equal((await c.raw('memory.create', { title: 't', text: 'x', scope: ['ghost'] })).error?.code, 'not_found');
  assert.equal((await c.raw('memory.create', { title: 't', text: 'x', scope: [] })).error?.code, 'bad_request');
  assert.equal((await c.raw('memory.create', { title: 't', text: 'x', scope: 'some' })).error?.code, 'bad_request');
  await c.request('profiles.remove', { id: later.id });
});

test('removing an account takes it out of every scope, and the clients hear of it', async () => {
  await clear();
  const extra = await c.request('profiles.add', { type: 'ollama', label: 'Gone soon' });
  const both = await c.request('memory.create', { title: 'Both', text: 'x', scope: ['a', extra.id] });
  const only = await c.request('memory.create', { title: 'Only', text: 'y', scope: [extra.id] });
  const all = await c.request('memory.create', { title: 'All', text: 'z' });
  await c.request('profiles.remove', { id: extra.id });
  const told = await c.waitEvent('memory.updated', (e) =>
    e.blocks.some((b) => b.id === only.id && Array.isArray(b.scope) && !b.scope.length),
  );
  const byId = new Map(told.blocks.map((b) => [b.id, b.scope]));
  assert.deepEqual(byId.get(both.id), ['a']);
  assert.deepEqual(byId.get(only.id), []);
  assert.equal(byId.get(all.id), 'all');
});

test('limits: title, text, total and number of blocks; empty text after trimming', async () => {
  await clear();
  const long = (n: number) => 'x'.repeat(n);
  assert.equal((await c.raw('memory.create', { title: long(MEMORY_LIMITS.title + 1), text: 'x' })).error?.code, 'bad_request');
  assert.equal((await c.raw('memory.create', { title: 't', text: long(MEMORY_LIMITS.text + 1) })).error?.code, 'bad_request');
  assert.equal((await c.raw('memory.create', { title: 't', text: '   \n ' })).error?.code, 'bad_request');
  assert.equal((await c.raw('memory.create', { title: '  ', text: 'x' })).error?.code, 'bad_request');
  const per = MEMORY_LIMITS.text;
  const full = MEMORY_LIMITS.total / per;
  const made = [];
  for (let i = 0; i < full; i++) made.push(await c.request('memory.create', { title: `t${i}`, text: long(per) }));
  const over = await c.raw('memory.create', { title: 'one more', text: 'x' });
  assert.equal(over.error?.code, 'bad_request');
  assert.match(String(over.error?.message), /characters/);
  // replacing a block's text counts the new text, not both
  await c.request('memory.update', { id: must(made[0]).id, text: long(per) });
  await clear();
  for (let i = 0; i < MEMORY_LIMITS.blocks; i++) await c.request('memory.create', { title: `n${i}`, text: 'x' });
  assert.match(String((await c.raw('memory.create', { title: 'too many', text: 'x' })).error?.message), /at most/);
  await clear();
});

test('memoryText: blocks in order, only enabled ones that apply, null when none', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const block = (id: string, over: object) => ({
    id,
    title: id,
    text: `${id} text\n`,
    enabled: true,
    scope: 'all' as const,
    order: 0,
    createdAt: at,
    updatedAt: at,
    ...over,
  });
  assert.equal(memoryText([], 'a'), null);
  assert.equal(memoryText([block('x', { enabled: false })], 'a'), null);
  assert.equal(memoryText([block('x', { scope: ['b'] })], 'a'), null);
  assert.equal(
    memoryText([block('x', {}), block('y', { scope: ['a'] })], 'a'),
    'Memory from ezAI (set by the user):\n\n## x\nx text\n\n## y\ny text',
  );
});

test('Claude Code sessions: memory reaches the turn, a change the next turn, switched off it is gone, scoped only its account', async () => {
  await clear();
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', prompt: 'first [memory]' });
  await done(td, s.id);
  assert.equal(lastText((await c.request('sessions.get', { id: s.id })).messages), 'Memory: none');
  const block = await c.request('memory.create', { title: 'Commits', text: 'Never push yourself.' });
  assert.equal(await reply(td, c, s.id, '[memory]'), 'Memory: Memory from ezAI (set by the user):\n\n## Commits\nNever push yourself.');
  await c.request('memory.update', { id: block.id, text: 'Push is fine.' });
  assert.match(await reply(td, c, s.id, '[memory]'), /## Commits\nPush is fine\.$/);
  await c.request('memory.update', { id: block.id, scope: ['b'] });
  assert.equal(await reply(td, c, s.id, '[memory]'), 'Memory: none');
  const onB = await c.request('sessions.create', { kind: 'code', profileId: 'b', prompt: 'new [memory]' });
  await done(td, onB.id);
  assert.match(lastText((await c.request('sessions.get', { id: onB.id })).messages), /Push is fine\./);
  await c.request('memory.update', { id: block.id, enabled: false });
  assert.equal(await reply(td, c, onB.id, '[memory]'), 'Memory: none');
  await clear();
});

async function signedIn(client: TestClient, type: 'chatgpt' | 'google') {
  const p = await client.request('profiles.add', { type, label: type });
  await client.request('profiles.login', { id: p.id });
  await client.waitEvent('profiles.login', (e) => e.id === p.id && e.ok);
  return p;
}

test('Codex: developer instructions on thread/start, and a change restarts Codex, which resumes the thread with the new ones', async () => {
  const t = await startTestDaemon();
  const cc = await connect(t);
  try {
    const p = await signedIn(cc, 'chatgpt');
    await cc.request('memory.create', { title: 'Commits', text: 'No co-author.' });
    const s = await cc.request('sessions.create', { kind: 'code', profileId: p.id, prompt: '[instructions]' });
    await done(t, s.id);
    assert.equal(
      lastText((await cc.request('sessions.get', { id: s.id })).messages),
      'Instructions: Memory from ezAI (set by the user):\n\n## Commits\nNo co-author.',
    );
    // the same memory keeps the warm process: nothing was resumed
    assert.equal(await reply(t, cc, s.id, '[resumed]'), 'null');
    const [block] = await cc.request('memory.list');
    await cc.request('memory.update', { id: must(block).id, text: 'Sign off.' });
    const resumed = JSON.parse(await reply(t, cc, s.id, '[resumed]'));
    assert.ok(resumed.threadId, 'a new process resumes the thread');
    assert.match(resumed.developerInstructions, /## Commits\nSign off\.$/);
    await cc.request('memory.update', { id: must(block).id, enabled: false });
    assert.equal(await reply(t, cc, s.id, '[instructions]'), 'Instructions: null');
  } finally {
    cc.close();
    await t.stop();
  }
});

test('Google (ACP): the first prompt of each process carries the memory, delimited; later prompts do not', async () => {
  const t = await startTestDaemon();
  const cc = await connect(t);
  try {
    const p = await signedIn(cc, 'google');
    const block = await cc.request('memory.create', { title: 'Commits', text: 'No co-author.' });
    const s = await cc.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'hello' });
    await done(t, s.id);
    assert.equal(
      lastText((await cc.request('sessions.get', { id: s.id })).messages),
      'Google: <ezai-memory>\nMemory from ezAI (set by the user):\n\n## Commits\nNo co-author.\n</ezai-memory>\n\nhello',
    );
    assert.equal(await reply(t, cc, s.id, 'again'), 'Google: again');
    await cc.request('memory.update', { id: block.id, text: 'Sign off.' });
    // a new process: the memory again, in front of whatever the process is sent first
    assert.match(
      await reply(t, cc, s.id, 'third'),
      /^Google: <ezai-memory>\n[^<]*## Commits\nSign off\.\n<\/ezai-memory>\n\n[\s\S]*third$/,
    );
  } finally {
    cc.close();
    await t.stop();
  }
});

test('a session host gets the memory with the turn', async () => {
  const t = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'h', label: 'H', type: 'claude', color: 1, secretRef: 'keychain:ezai/mem-h' });
    },
    { sessionHosts: true },
  );
  await t.app.secrets.set('keychain:ezai/mem-h', 'dummy');
  const cc = await connect(t);
  try {
    await cc.request('memory.create', { title: 'Hosted', text: 'Across the socket.' });
    const s = await cc.request('sessions.create', { kind: 'code', profileId: 'h', prompt: '[memory]' });
    await done(t, s.id);
    assert.match(lastText((await cc.request('sessions.get', { id: s.id })).messages), /## Hosted\nAcross the socket\.$/);
  } finally {
    cc.close();
    await t.stop();
  }
});
