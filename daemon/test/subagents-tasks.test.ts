import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { AgentTask } from '../../protocol/index.ts';
import type { SessionsCtx } from '../src/modules/sessions/context.ts';
import { hostFor } from '../src/modules/sessions/process-host.ts';
import { connect, isToolUse, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

let td: TestDaemon;
let c: TestClient;
let cwd: string;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/tasks-a' });
  });
  await td.app.secrets.set('keychain:ezai/tasks-a', 'dummy');
  cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});
const idle = (sid: string) => c.waitEvent('session.updated', (e) => e.session.id === sid && e.session.status === 'idle');

test('subagent parts carry parentToolUseId and are stored with the message', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'go [subagent]' });
  await idle(s.id);
  const g = await c.request('sessions.get', { id: s.id });
  const parts = g.messages.flatMap((m) => m.parts);
  const task = parts.filter(isToolUse).find((p) => p.name === 'Task');
  assert.ok(task);
  const sub = parts.filter((p) => p.parentToolUseId === task.toolUseId);
  assert.deepEqual(
    sub.map((p) => p.type),
    ['text', 'tool_use', 'tool_result'],
  );
  assert.ok(parts.some((p) => p.type === 'tool_result' && p.toolUseId === task.toolUseId && !p.parentToolUseId));
});

test('a background task outlives the turn and completes', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'start [bg]' });
  const started = await c.waitEvent('session.task', (e) => e.sid === s.id && e.task.status === 'running');
  await idle(s.id);
  const g = await c.request('sessions.get', { id: s.id });
  assert.equal(g.process, true);
  assert.equal(g.tasks[0]?.id, started.task.id);
  assert.equal(g.tasks[0]?.background, true);
  const done = await c.waitEvent('session.task', (e) => e.sid === s.id && e.task.status === 'completed', 5000);
  assert.ok(done.task.endedAt);
});

test('an idle session says how many workers it has, until the last one ended', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'start [bg]' });
  await idle(s.id);
  assert.equal((await c.request('sessions.get', { id: s.id })).session.workers, 1);
  await c.waitEvent('session.updated', (e) => e.session.id === s.id && e.session.status === 'idle' && !('workers' in e.session), 5000);
  assert.equal('workers' in (await c.request('sessions.get', { id: s.id })).session, false);
});

test('a process that is gone without a word takes its workers along', () => {
  const told: string[] = [];
  const task: AgentTask = {
    id: 't',
    type: 'agent',
    description: 'x',
    status: 'running',
    background: true,
    startedAt: new Date().toISOString(),
  };
  const ctx = {
    store: { get: (id: string) => ({ id }) },
    tasks: new Map([['s', new Map([['t', task]])]]),
    lives: new Map(),
    goals: new Map(),
    procs: new Map(),
    stopping: false,
    app: { bus: { emit() {} } },
    emit: (ev: string, d: { task?: AgentTask }) => told.push([ev, d.task?.status ?? ''].join(' ').trim()),
  };
  hostFor(ctx as unknown as SessionsCtx, 's').process(null);
  assert.deepEqual(told, ['session.task stopped', 'session.updated', 'session.process']);
});

test('stopTask stops a running task; unknown task is not_found; close ends the process', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'start [bg]' });
  const started = await c.waitEvent('session.task', (e) => e.sid === s.id && e.task.status === 'running');
  await idle(s.id);
  assert.equal((await c.raw('sessions.stopTask', { id: s.id, taskId: 'nope' })).error?.code, 'not_found');
  await c.request('sessions.stopTask', { id: s.id, taskId: started.task.id });
  const st = await c.waitEvent('session.task', (e) => e.sid === s.id && e.task.status === 'stopped');
  assert.equal(st.task.id, started.task.id);
  await c.request('sessions.close', { id: s.id });
  await c.waitEvent('session.process', (e) => e.sid === s.id && e.alive === false);
  assert.equal((await c.request('sessions.get', { id: s.id })).process, false);
  assert.equal((await c.raw('sessions.stopTask', { id: s.id, taskId: started.task.id })).error?.code, 'not_found');
});
