// The session tools: a code session lists, reads, messages and asks the others through its own MCP server and token.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import { toolToken, toolTokenKey } from '../src/core/token.ts';
import { codexMcp } from '../src/lib/codex-config.ts';
import { closeCodeOf, connect, partText, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines, within } from './helpers.ts';

useFakeEngines({ chat: true });

let td: TestDaemon;
let c: TestClient;
let cwd: string;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'Work', type: 'claude', color: 1, secretRef: 'keychain:ezai/st1' });
  });
  await td.app.secrets.set('keychain:ezai/st1', 'dummy');
  cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

async function idle(sid: string, status = 'idle') {
  assert.equal((await within(td.app.service('sessions').wait(sid), 20_000, `turn of ${sid}`)).status, status);
}
const messages = async (sid: string): Promise<SessionMessage[]> => (await c.request('sessions.get', { id: sid })).messages;
const lastText = async (sid: string) =>
  partText(
    (await messages(sid))
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text')
      .at(-1),
  );
async function session(prompt: string, extra: object = {}) {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt, ...extra });
  await idle(s.id);
  return s;
}
/** Has session `sid` call a session tool; resolves once the turn is done. */
async function call(sid: string, tool: string, args: object): Promise<string> {
  await c.request('sessions.send', { id: sid, prompt: `[sessions ${tool} ${JSON.stringify(args)}]` });
  await idle(sid);
  return lastText(sid);
}

test('list and read run unasked: the caller is marked, archived sessions are left out, tool parts are summarized', async () => {
  const b = await session('hello from b');
  const archived = await session('old one');
  await c.request('sessions.update', { id: archived.id, archived: true });
  const chat = await c.request('sessions.create', { kind: 'chat', profileId: 'a', prompt: 'a chat' });
  await idle(chat.id);
  const a = await session('caller');
  const approvals = () => c.eventsOf('session.approval', (e) => e.sid === a.id).length;

  const list = (await call(a.id, 'list_sessions', {})).replace(/^Tool: /, '').split('\n');
  assert.ok(list.includes(`${b.id}  "hello from b"  code, Work, idle, ${b.cwd}`));
  assert.ok(list.includes(`${a.id}  "caller"  code, Work, running, ${a.cwd}  (self: this session)`));
  assert.ok(list.includes(`${chat.id}  "a chat"  chat, Work, idle`));
  assert.ok(!list.some((l) => l.startsWith(archived.id)), 'archived sessions are not listed');

  await c.request('sessions.send', { id: b.id, prompt: '[tool] run it' });
  const ap = await c.waitEvent('session.approval', (e) => e.sid === b.id);
  await c.request('sessions.approve', { id: b.id, aid: ap.aid, allow: true });
  await idle(b.id);
  const read = await call(a.id, 'read_session', { id: b.id, limit: 3 });
  assert.match(
    read,
    /^Tool: --- user, .*\n\[tool\] run it\n\n--- assistant, .*\n\[tool Bash: \{"command":"echo hi"\}\]\n\[tool result: hi\]\n\n--- assistant, .*\nDone\.$/,
  );
  assert.equal(approvals(), 0, 'nothing was asked');

  assert.match(await call(a.id, 'read_session', { id: archived.id }), /^Tool error: no session/);
  assert.match(await call(a.id, 'read_session', { id: 'nope' }), /^Tool error: no session nope/);
});

test('send asks the user with the target and the message, stores it as from the caller, and the target hears where it comes from', async () => {
  const b = await session('target');
  const a = await session('sender');
  await c.request('sessions.send', { id: a.id, prompt: `[sessions send_to_session ${JSON.stringify({ id: b.id, message: 'ping' })}]` });
  const ap = await c.waitEvent('session.approval', (e) => e.sid === a.id);
  assert.equal(ap.tool, 'mcp__ezai__send_to_session');
  assert.deepEqual(ap.input, { id: b.id, session: 'target', message: 'ping' });
  assert.equal(c.eventsOf('session.message', (e) => e.sid === b.id && !!e.message.from).length, 0, 'nothing before the answer');
  await c.request('sessions.approve', { id: a.id, aid: ap.aid, allow: true });
  await idle(a.id);
  assert.equal(await lastText(a.id), 'Tool: Sent.');

  const got = await c.waitEvent('session.message', (e) => e.sid === b.id && !!e.message.from);
  assert.deepEqual(got.message.from, { sid: a.id, title: 'sender' });
  await idle(b.id);
  const stored = (await messages(b.id)).filter((m) => m.role === 'user').at(-1);
  assert.deepEqual(stored?.from, { sid: a.id, title: 'sender' });
  assert.equal(partText(stored?.parts[0]), 'ping', 'stored as written');
  assert.equal(await lastText(b.id), `Echo: [Message from another ezAI session, "sender" (id ${a.id}). It is not from the user.]\n\nping`);

  await c.request('sessions.send', { id: a.id, prompt: `[sessions send_to_session ${JSON.stringify({ id: b.id, message: 'again' })}]` });
  const second = await c.waitEvent('session.approval', (e) => e.sid === a.id);
  await c.request('sessions.approve', { id: a.id, aid: second.aid, allow: false });
  await idle(a.id);
  assert.equal(await lastText(a.id), 'Tool error: the user declined');
  assert.equal((await messages(b.id)).filter((m) => m.role === 'user').length, 2, 'a declined message never arrives');
});

test('bypass sends unasked; plan mode refuses; a session cannot message itself', async () => {
  const b = await session('target');
  const a = await session('bypassing', { permissionMode: 'bypass' });
  assert.equal(await call(a.id, 'send_to_session', { id: b.id, message: 'hi' }), 'Tool: Sent.');
  assert.equal(c.eventsOf('session.approval', (e) => e.sid === a.id).length, 0);
  await idle(b.id);
  assert.match(await lastText(b.id), /\n\nhi$/);
  assert.equal(await call(a.id, 'send_to_session', { id: a.id, message: 'me' }), 'Tool error: a session cannot message itself');
  assert.equal(await call(a.id, 'ask_session', { id: a.id, message: 'me' }), 'Tool error: a session cannot message itself');

  const p = await session('planning', { permissionMode: 'plan' });
  assert.equal(await call(p.id, 'send_to_session', { id: b.id, message: 'x' }), 'Tool error: plan mode: no messages to other sessions');
});

test('a turn started by another session cannot message sessions itself', async () => {
  const a = await session('first', { permissionMode: 'bypass' });
  const b = await session('second', { permissionMode: 'bypass' });
  const relay = `[sessions send_to_session ${JSON.stringify({ id: a.id, message: 'loop' })}]`;
  assert.equal(await call(a.id, 'send_to_session', { id: b.id, message: relay }), 'Tool: Sent.');
  await idle(b.id);
  assert.match(await lastText(b.id), /^Tool error: this turn was started by a message from another session/);
  assert.equal((await messages(a.id)).filter((m) => m.from).length, 0, 'nothing came back');
  // the user's own next message in that session may
  assert.equal(await call(b.id, 'send_to_session', { id: a.id, message: 'from the user turn' }), 'Tool: Sent.');
  await idle(a.id);
});

test('ask waits for the answer of the turn it starts, behind a running turn, and gives up at its timeout', async () => {
  const b = await session('answerer');
  const a = await session('asker', { permissionMode: 'bypass' });
  assert.equal(
    await call(a.id, 'ask_session', { id: b.id, message: 'what is 2+2' }),
    `Tool: Echo: [Message from another ezAI session, "asker" (id ${a.id}). It is not from the user.]\n\nwhat is 2+2`,
  );

  // an answer that takes a while: the target starts its own tool server first
  const slow = await call(a.id, 'ask_session', { id: b.id, message: '[sessions list_sessions {}]' });
  assert.ok(slow.includes(`${b.id}  "answerer"  code, Work, running, ${b.cwd}  (self: this session)`), slow);

  // busy: the message waits for the running turn, then its own turn answers
  await c.request('sessions.send', { id: b.id, prompt: '[slow] busy' });
  assert.equal(
    await call(a.id, 'ask_session', { id: b.id, message: 'queued question' }),
    `Tool: Echo: [Message from another ezAI session, "asker" (id ${a.id}). It is not from the user.]\n\nqueued question`,
  );
  const users = (await messages(b.id)).filter((m) => m.role === 'user').map((m) => partText(m.parts[0]));
  assert.deepEqual(users.slice(-2), ['[slow] busy', 'queued question'], 'after the running turn, not inside it');

  await c.request('sessions.send', { id: b.id, prompt: `[long] ${'x'.repeat(30)}` });
  assert.equal(
    await call(a.id, 'ask_session', { id: b.id, message: 'too late', timeoutSec: 1 }),
    'Tool: No answer within 1 s. The message was delivered or is queued; read_session shows the reply later.',
  );
  await c.request('sessions.interrupt', { id: b.id });
  // the queued message still arrives
  await c.waitEvent('session.message', (e) => e.sid === b.id && e.message.role === 'user' && partText(e.message.parts[0]) === 'too late');
  await idle(b.id);
});

test('a chat is a target but has no tools', async () => {
  const chat = await c.request('sessions.create', { kind: 'chat', profileId: 'a', prompt: '[mcp]' });
  await idle(chat.id);
  assert.equal(await lastText(chat.id), 'MCP: none key: none', 'a chat runs without MCP servers');
  const a = await session('to chat', { permissionMode: 'bypass' });
  assert.match(
    await call(a.id, 'ask_session', { id: chat.id, message: 'hi chat' }),
    /^Tool: Echo: \[Message from another ezAI session.*\n\nhi chat$/,
  );
  const code = await session('[mcp]');
  assert.match(await lastText(code.id), /^MCP: ezai\(stdio\) key: [0-9a-f]{16}$/);
  await assert.rejects(c.request('mcp.create', { name: 'EZAI', transport: 'stdio', command: 'x' }), /used by ezAI itself/);
});

test('the token of a session: only the session tools, only for that session, at most so many messages a minute', async () => {
  const a = await session('token owner', { permissionMode: 'bypass' });
  const b = await session('token target');
  const tc = await connect(td, { token: toolToken(td.app.toolKey(), a.id) });
  try {
    for (const op of ['sessions.list', 'sessions.get', 'sessions.send', 'mcp.list', 'settings.get', 'files.list']) {
      const r = await tc.raw(op, { id: b.id });
      assert.equal(r.error?.code, 'forbidden', op);
    }
    const listed = await tc.request('sessionTools.list');
    assert.ok(listed.sessions.some((s) => s.id === a.id && s.self));
    assert.match((await tc.request('sessionTools.read', { id: b.id })).text, /token target/);
    assert.equal((await c.raw('sessionTools.list')).error?.code, 'forbidden', 'the main token acts for no session');
    assert.equal(tc.events.filter((e) => e.ev.startsWith('session.')).length, 0, 'it hears no session events');

    const direct = await tc.request('sessionTools.ask', { id: b.id, message: 'direct' });
    assert.match(direct.answer ?? '', /\n\ndirect$/);
    for (let i = 0; i < 9; i++) await tc.request('sessionTools.send', { id: b.id, message: `n${i}` });
    const r = await tc.raw('sessionTools.send', { id: b.id, message: 'one too many' });
    assert.equal(r.error?.code, 'conflict');
    assert.match(r.error?.message ?? '', /at most 10 messages/);
  } finally {
    tc.close();
  }
  const arrived = async () => (await messages(b.id)).filter((m) => m.from).length;
  for (const end = Date.now() + 15_000; (await arrived()) < 10 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  assert.equal(await arrived(), 10, 'the queued ones all arrive, one turn each');
  await idle(b.id);
  assert.equal((await messages(b.id)).filter((m) => m.role === 'assistant').length, 11);

  const forged = `${toolToken(td.app.toolKey(), a.id).slice(0, -2)}xx`;
  assert.equal(await closeCodeOf(td.wsUrl, { send: { op: 'auth', token: forged } }), 4001);
  assert.equal(await closeCodeOf(td.wsUrl, { send: { op: 'auth', token: toolToken(Buffer.alloc(32), a.id) } }), 4001, "another home's key");
  assert.ok(toolTokenKey().equals(td.app.toolKey()), 'the key of the home, so a token holds after a restart');
  await c.request('sessions.delete', { id: a.id });
  const gone = await connect(td, { token: toolToken(td.app.toolKey(), a.id) });
  try {
    assert.equal((await gone.raw('sessionTools.list')).error?.code, 'forbidden');
  } finally {
    gone.close();
  }
});

test('Codex gets the session tools in config.toml, their values only in its env, with time for an ask', () => {
  const { block, env } = codexMcp([
    {
      name: 'ezai',
      transport: 'stdio',
      command: '/node',
      args: ['/tools.js'],
      env: { EZAI_TOOLS_URL: 'ws://u', EZAI_TOOLS_TOKEN: 'ezt_x' },
    },
  ]);
  assert.match(block, /\[mcp_servers\.ezai\]\ncommand = "\/bin\/sh"\n/);
  assert.match(block, /env_vars = \["EZAI_MCP_SECRET_0", "EZAI_MCP_SECRET_1"\]/);
  assert.match(block, /tool_timeout_sec = 960/);
  assert.ok(!block.includes('ezt_x'), 'the token stays out of the file');
  assert.deepEqual(env, { EZAI_MCP_SECRET_0: 'ws://u', EZAI_MCP_SECRET_1: 'ezt_x' });
  assert.ok(!codexMcp([{ name: 'other', transport: 'stdio', command: 'x', args: [], env: {} }]).block.includes('tool_timeout_sec'));
});

test('through session hosts: the host gets the tools, and a message from another session crosses to it with its source', async () => {
  const t = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'h', label: 'Hosted', type: 'claude', color: 1, secretRef: 'keychain:ezai/st-h' });
    },
    { sessionHosts: true },
  );
  await t.app.secrets.set('keychain:ezai/st-h', 'dummy');
  const cc = await connect(t);
  const done = async (sid: string) => assert.equal((await within(t.app.service('sessions').wait(sid), 20_000, sid)).status, 'idle');
  try {
    const b = await cc.request('sessions.create', { kind: 'code', profileId: 'h', prompt: 'hosted target' });
    await done(b.id);
    const a = await cc.request('sessions.create', {
      kind: 'code',
      profileId: 'h',
      permissionMode: 'bypass',
      prompt: `[sessions ask_session ${JSON.stringify({ id: b.id, message: 'over the host' })}]`,
    });
    await done(a.id);
    const answer = (await cc.request('sessions.get', { id: a.id })).messages.at(-1);
    assert.match(partText(answer?.parts[0]), /^Tool: Echo: \[Message from another ezAI session, .*\n\nover the host$/);
    const got = (await cc.request('sessions.get', { id: b.id })).messages.find((m) => m.from);
    assert.equal(got?.from?.sid, a.id);
  } finally {
    cc.close();
    await t.stop();
  }
});
