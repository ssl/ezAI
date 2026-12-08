// beginTurn on its own: re-opening a turn whose runtime outlived a daemon restart.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { MessagePart } from '../../protocol/index.ts';
import { createSessionsContext, type SessionsCtx } from '../src/modules/sessions/context.ts';
import { beginTurn } from '../src/modules/sessions/turns.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

let td: TestDaemon;
let c: TestClient;
let ctx: SessionsCtx;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/test1' });
  });
  await td.app.secrets.set('keychain:ezai/test1', 'dummy');
  c = await connect(td);
  // a second context on the same database: these turns are begun by the test, not by an op
  ctx = createSessionsContext(td.app);
});
after(async () => {
  c.close();
  await td.stop();
});

/** A session whose first turn is over: one user message, one assistant message. */
async function finishedSession(): Promise<string> {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd: td.home, prompt: 'hello' });
  await c.waitEvent('session.updated', (e) => e.session.id === s.id && e.session.status === 'idle');
  return s.id;
}
const messages = async (sid: string) => (await c.request('sessions.get', { id: sid })).messages;
const toolUse: MessagePart = { type: 'tool_use', toolUseId: 'tu_1', name: 'Bash', input: { command: 'ls' } };

test('resume: the turn continues on the last assistant message', async () => {
  const sid = await finishedSession();
  const before = await messages(sid);
  const turn = beginTurn(ctx, sid, { resume: true });
  assert.equal(turn.live.curMsg, before.at(-1)?.id);
  assert.equal((await c.request('sessions.get', { id: sid })).session.status, 'running');

  turn.sink.tool(toolUse);
  const now = await messages(sid);
  assert.equal(now.length, before.length, 'no new message');
  assert.deepEqual(now.at(-1)?.parts.at(-1), toolUse);

  turn.finish();
  await turn.live.done;
  assert.equal((await c.request('sessions.get', { id: sid })).session.status, 'idle');
});

test('without resume a tool part starts a new assistant message', async () => {
  const sid = await finishedSession();
  const before = await messages(sid);
  const turn = beginTurn(ctx, sid);
  assert.equal(turn.live.curMsg, null);
  turn.sink.tool(toolUse);
  assert.equal((await messages(sid)).length, before.length + 1);
  turn.finish();
});

test('resume: a turn that had not answered yet has no message to continue on', async () => {
  const sid = await finishedSession();
  ctx.store.addMessage(sid, {
    id: td.app.newId(),
    role: 'user',
    parts: [{ type: 'text', text: 'next' }],
    createdAt: new Date().toISOString(),
  });
  const turn = beginTurn(ctx, sid, { resume: true });
  assert.equal(turn.live.curMsg, null);
  turn.finish();
});
