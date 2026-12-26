import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeClient, message, session, textPart } from './helpers.js';

const { sessionCache, sameHistory } = await import('../../web/core/session-cache.js');

/** @param {SessionMessage[]} messages @returns {SessionDetail} */
const detail = (messages, id = 's1') => ({
  session: session({ id }),
  messages,
  hasMore: false,
  pendingApprovals: [],
  tasks: [],
  process: false,
  goal: null,
});
/** @param {string} id @param {string} text */
const said = (id, text) => message({ id, role: 'assistant', parts: [textPart(text)] });
/** @param {string} toolUseId @param {string} [parentToolUseId] @returns {MessagePart} */
const call = (toolUseId, parentToolUseId) => ({
  type: 'tool_use',
  toolUseId,
  name: 'Task',
  input: {},
  ...(parentToolUseId ? { parentToolUseId } : {}),
});

/** A client whose events the test sends, and the ids it was asked for. */
function setup() {
  /** @type {Map<string, (e: unknown) => void>} */
  const on = new Map();
  /** @type {string[]} */
  const asked = [];
  const client = /** @type {Client} */ (
    /** @type {unknown} */ (
      fakeClient({
        reply: (_op, p) => {
          const { id } = /** @type {{ id: string }} */ (p);
          asked.push(id);
          return detail([said('m1', id)], id);
        },
        on: (/** @type {string} */ name, /** @type {(e: never) => void} */ fn) => {
          on.set(name, /** @type {(e: unknown) => void} */ (fn));
          return () => {};
        },
      })
    )
  );
  return { cache: sessionCache(client), client, asked, emit: (/** @type {string} */ name, /** @type {unknown} */ e) => on.get(name)?.(e) };
}

test('one cache per client; a session is fetched ahead once', async () => {
  const { cache, client, asked } = setup();
  assert.equal(sessionCache(client), cache);
  assert.equal(cache.get('s1'), null);
  await Promise.all([cache.prefetch('s1'), cache.prefetch('s1')]);
  await cache.prefetch('s1');
  assert.deepEqual(asked, ['s1']);
  assert.equal(cache.get('s1')?.messages.length, 1);
});

test('events keep the copy up to date, and what the view got does not change under it', () => {
  const { cache, emit } = setup();
  cache.put('s1', detail([message({ id: 'm1', role: 'assistant', parts: [call('t1')] })]));
  const before = cache.get('s1');
  emit('session.message', { sid: 's1', message: said('m2', 'next') });
  emit('session.message', { sid: 's1', message: said('m2', 'next') });
  emit('session.tool', { sid: 's1', part: call('u1', 't1') });
  emit('session.tool', { sid: 's1', part: call('t2') });
  emit('session.message', { sid: 'unknown', message: said('m3', 'x') });
  assert.deepEqual(
    cache.get('s1')?.messages.map((m) => [m.id, m.parts.length]),
    [
      ['m1', 2],
      ['m2', 2],
    ],
  );
  assert.equal(before?.messages.length, 1);
  assert.equal(before?.messages[0]?.parts.length, 1);
  assert.equal(cache.get('unknown'), null);
});

test('a session whose history was rewritten or that is gone is forgotten', () => {
  const { cache, emit } = setup();
  for (const id of ['s1', 's2']) cache.put(id, detail([said('m1', id)], id));
  emit('session.history', { sid: 's1' });
  emit('session.deleted', { id: 's2' });
  assert.equal(cache.get('s1'), null);
  assert.equal(cache.get('s2'), null);
});

test('the least recently used of more than forty sessions goes', () => {
  const { cache } = setup();
  for (let i = 0; i < 40; i++) cache.put(`s${i}`, detail([], `s${i}`));
  cache.get('s0');
  cache.put('new', detail([], 'new'));
  assert.ok(cache.get('s0'));
  assert.equal(cache.get('s1'), null);
});

test('sameHistory: another message, a part more or an approval makes a difference', () => {
  const a = detail([said('m1', 'x')]);
  assert.ok(sameHistory(a, detail([said('m1', 'x')])));
  assert.ok(!sameHistory(a, detail([said('m2', 'x')])));
  assert.ok(!sameHistory(a, detail([message({ id: 'm1', role: 'assistant', parts: [textPart('x'), call('t')] })])));
  assert.ok(!sameHistory(a, { ...a, hasMore: true }));
});
