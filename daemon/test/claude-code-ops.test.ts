// The Claude Code extras of a session against a scripted runtime that has a live process to ask.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { TurnInput, TurnSink } from '../src/sessions/runtime.ts';
import { FakeRuntime } from './fakes/fake-runtime.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

/** The scripted runtime with the Claude Code process calls on top; `live` holds the sessions whose process is up. */
class ClaudeCodeRuntime extends FakeRuntime {
  live = new Set<string>();
  rewinds: Array<{ sid: string; messageId: string; dryRun: boolean }> = [];
  toggles: Array<{ sid: string; name: string; enabled: boolean }> = [];

  override async run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    this.live.add(input.sid);
    if (input.prompt.includes('[goal]')) input.host?.goal?.({ condition: 'the tests pass', iterations: 1 });
    await super.run(input, sink, signal);
  }
  override close(sid: string): void {
    this.live.delete(sid);
    super.close(sid);
  }
  async rewind(sid: string, messageId: string, dryRun: boolean) {
    this.rewinds.push({ sid, messageId, dryRun });
    return messageId === 'gone'
      ? { canRewind: false, error: 'no checkpoint for this message' }
      : { canRewind: true, filesChanged: ['a.txt'], insertions: 2, deletions: 1 };
  }
  async mcp(sid: string) {
    return this.live.has(sid) ? [{ name: 'files', status: 'connected', tools: 3 }] : null;
  }
  async commands(sid: string) {
    return this.live.has(sid)
      ? [
          { name: 'goal', description: 'Work until a condition holds', hint: '<condition>' },
          { name: 'deploy', description: 'The built-in one loses from the file' },
        ]
      : null;
  }
  async mcpToggle(sid: string, name: string, enabled: boolean) {
    if (!this.live.has(sid)) return false;
    this.toggles.push({ sid, name, enabled });
    return true;
  }
}

useFakeEngines({ chat: true });

const runtime = new ClaudeCodeRuntime();
let td: TestDaemon;
let c: TestClient;
let cwd: string;
before(async () => {
  td = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'work', label: 'Work', type: 'claude', color: 1, secretRef: 'keychain:ezai/work' });
    },
    { engines: { claudeCode: () => runtime } },
  );
  await td.app.secrets.set('keychain:ezai/work', 'dummy');
  cwd = join(td.home, 'proj');
  mkdirSync(join(cwd, 'src', 'deep'), { recursive: true });
  mkdirSync(join(cwd, '.claude', 'commands'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'deep', 'Widget.ts'), '');
  writeFileSync(join(cwd, 'src', 'widget-notes.md'), '');
  writeFileSync(join(cwd, 'readme.md'), '');
  writeFileSync(join(cwd, '.claude', 'commands', 'deploy.md'), '---\ndescription: Ship it\nargument-hint: <target>\n---\nShip.\n');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

const idle = (sid: string) => c.waitEvent('session.updated', (e) => e.session.id === sid && e.session.status === 'idle');
async function session(prompt = 'hi') {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'work', cwd, prompt });
  await idle(s.id);
  return s;
}
const codeOf = async (op: string, params: object) => (await c.raw(op, params)).error?.code;

test('sessions.rewind passes a preview and the real thing to Claude Code and hands back what it says', async () => {
  const s = await session();
  const preview = await c.request('sessions.rewind', { id: s.id, messageId: 'm1', dryRun: true });
  assert.deepEqual(preview, { canRewind: true, filesChanged: ['a.txt'], insertions: 2, deletions: 1 });
  assert.equal((await c.request('sessions.rewind', { id: s.id, messageId: 'm1' })).canRewind, true);
  assert.deepEqual(
    runtime.rewinds.filter((r) => r.sid === s.id),
    [
      { sid: s.id, messageId: 'm1', dryRun: true },
      { sid: s.id, messageId: 'm1', dryRun: false },
    ],
  );
  assert.deepEqual(await c.request('sessions.rewind', { id: s.id, messageId: 'gone' }), {
    canRewind: false,
    error: 'no checkpoint for this message',
  });
});

test('sessions.rewind refuses a running session, an unknown one, a chat, and a call without a message', async () => {
  const running = await c.request('sessions.create', { kind: 'code', profileId: 'work', cwd, prompt: '[long] a turn that takes a while' });
  await c.waitEvent('session.delta', (e) => e.sid === running.id);
  assert.equal(await codeOf('sessions.rewind', { id: running.id, messageId: 'm1' }), 'conflict');
  await c.request('sessions.interrupt', { id: running.id });
  await idle(running.id);
  assert.equal(runtime.rewinds.filter((r) => r.sid === running.id).length, 0);

  assert.equal(await codeOf('sessions.rewind', { id: 'nope', messageId: 'm1' }), 'not_found');
  assert.equal(await codeOf('sessions.rewind', { id: running.id }), 'bad_request');
  assert.equal(await codeOf('sessions.rewind', { messageId: 'm1' }), 'bad_request');

  const chat = await c.request('sessions.create', { kind: 'chat', profileId: 'local', model: 'llama3', prompt: 'hi' });
  await idle(chat.id);
  const refused = (await c.raw('sessions.rewind', { id: chat.id, messageId: 'm1' })).error;
  assert.equal(refused?.code, 'bad_request');
  assert.match(refused?.message ?? '', /only available for Claude Code/);
});

test('sessions.mcp lists the servers of the live process and says when there is none', async () => {
  const s = await session();
  assert.deepEqual(await c.request('sessions.mcp', { id: s.id }), {
    alive: true,
    servers: [{ name: 'files', status: 'connected', tools: 3 }],
  });
  runtime.close(s.id);
  assert.deepEqual(await c.request('sessions.mcp', { id: s.id }), { alive: false, servers: [] });
  assert.equal(await codeOf('sessions.mcp', { id: 'nope' }), 'not_found');
  assert.equal(await codeOf('sessions.mcp', {}), 'bad_request');
});

test('sessions.mcpToggle reaches the live process and is a conflict without one', async () => {
  const s = await session();
  assert.deepEqual(await c.request('sessions.mcpToggle', { id: s.id, name: 'files', enabled: false }), {});
  assert.deepEqual(await c.request('sessions.mcpToggle', { id: s.id, name: 'files', enabled: true }), {});
  assert.deepEqual(
    runtime.toggles.filter((t) => t.sid === s.id),
    [
      { sid: s.id, name: 'files', enabled: false },
      { sid: s.id, name: 'files', enabled: true },
    ],
  );
  runtime.close(s.id);
  assert.equal(await codeOf('sessions.mcpToggle', { id: s.id, name: 'files', enabled: true }), 'conflict');
  assert.equal(await codeOf('sessions.mcpToggle', { id: s.id, name: 'files' }), 'bad_request');
  assert.equal(await codeOf('sessions.mcpToggle', { id: s.id, name: '', enabled: true }), 'bad_request');
  assert.equal(await codeOf('sessions.mcpToggle', { id: 'nope', name: 'files', enabled: true }), 'not_found');
});

test('sessions.files searches the folder of a session or a given folder, the shortest path first, and stays inside the file roots', async () => {
  const s = await session();
  const bySession = (await c.request('sessions.files', { id: s.id, q: 'widget' })).files;
  assert.deepEqual(bySession, ['src/deep/Widget.ts', 'src/widget-notes.md']);
  assert.deepEqual((await c.request('sessions.files', { cwd, q: 'deep wid' })).files, ['src/deep/Widget.ts']);
  assert.deepEqual((await c.request('sessions.files', { cwd, q: 'no such file' })).files, []);
  assert.deepEqual((await c.request('sessions.files', { q: 'widget' })).files, []);
  assert.equal(await codeOf('sessions.files', { cwd: tmpdir(), q: 'a' }), 'forbidden');
  assert.equal(await codeOf('sessions.files', { id: 'nope', q: 'a' }), 'not_found');
  assert.equal(await codeOf('sessions.files', { cwd }), 'bad_request');
});

test('sessions.commands joins the commands of the folder with those of the live process; a file wins from a built-in of the same name', async () => {
  const s = await session();
  const { commands } = await c.request('sessions.commands', { id: s.id });
  assert.deepEqual(commands, [
    { name: 'deploy', kind: 'command', description: 'Ship it', hint: '<target>' },
    { name: 'goal', kind: 'command', description: 'Work until a condition holds', hint: '<condition>' },
  ]);
  runtime.close(s.id);
  assert.deepEqual(
    (await c.request('sessions.commands', { id: s.id })).commands.map((x) => x.name),
    ['deploy'],
  );
  // the new-chat screen has no session yet
  assert.deepEqual(
    (await c.request('sessions.commands', { cwd, profileId: 'work' })).commands.map((x) => x.name),
    ['deploy'],
  );
  assert.deepEqual((await c.request('sessions.commands', {})).commands, []);
  assert.equal(await codeOf('sessions.commands', { cwd: tmpdir() }), 'forbidden');
});

test('a goal Claude Code sets is told to the clients, kept with the session, and gone when the process ends', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'work', cwd, prompt: '[goal] make it green' });
  const set = await c.waitEvent('session.goal', (e) => e.sid === s.id);
  assert.deepEqual(set.goal, { condition: 'the tests pass', iterations: 1 });
  await idle(s.id);
  assert.deepEqual((await c.request('sessions.get', { id: s.id })).goal, { condition: 'the tests pass', iterations: 1 });
  runtime.close(s.id);
  assert.equal((await c.waitEvent('session.goal', (e) => e.sid === s.id)).goal, null);
  assert.equal((await c.request('sessions.get', { id: s.id })).goal, null);
});
