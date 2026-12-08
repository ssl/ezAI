import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connect, must, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

let td: TestDaemon;
let c: TestClient;
let cwd: string;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/rt1' });
  });
  await td.app.secrets.set('keychain:ezai/rt1', 'dummy');
  cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

const svc = () => td.app.service('routines');
const mk = (extra: object = {}) =>
  c.request('routines.create', { name: 'r', cron: '0 8 * * *', profileId: 'a', cwd, prompt: 'hello', ...extra });
/** Fails when the run was skipped. */
const run = async (id: string) => {
  const t = await c.request('routines.run', { id });
  if ('skipped' in t) throw new Error('routine run was skipped');
  return t;
};
const future = () => new Date(Date.now() + 400 * 86_400_000);

test('create computes nextRunAt and rejects a bad cron expression or profile', async () => {
  const r = await mk({ name: 'morning' });
  assert.equal(r.enabled, true);
  assert.equal(r.permissionMode, 'plan');
  assert.equal(r.concurrency, 'skip');
  assert.ok(new Date(must(r.nextRunAt, 'nextRunAt')).getTime() > Date.now());
  assert.equal(new Date(must(r.nextRunAt, 'nextRunAt')).getHours(), 8);
  assert.ok((await c.request('routines.list')).some((x) => x.id === r.id));
  const bad = await c.raw('routines.create', { name: 'x', cron: '61 * * * *', profileId: 'a', prompt: 'p' });
  assert.equal(bad.error?.code, 'bad_request');
  const badUpd = await c.raw('routines.update', { id: r.id, cron: 'nope' });
  assert.equal(badUpd.error?.code, 'bad_request');
  const nop = await c.raw('routines.create', { name: 'x', cron: '* * * * *', profileId: 'zzz', prompt: 'p' });
  assert.equal(nop.error?.code, 'not_found');
});

test('update reschedules, disabling clears nextRunAt, and a routine can be deleted', async () => {
  const r = await mk();
  const u = await c.request('routines.update', { id: r.id, cron: '30 6 * * *' });
  assert.equal(new Date(must(u.nextRunAt, 'nextRunAt')).getMinutes(), 30);
  const d = await c.request('routines.update', { id: r.id, enabled: false, name: 'off' });
  assert.equal(d.nextRunAt, null);
  assert.equal(d.name, 'off');
  const told = await c.waitEvent('routine.updated', (e) => e.routine.id === r.id && !e.routine.enabled);
  assert.deepEqual(told.routine, d);
  await c.request('routines.delete', { id: r.id });
  await c.waitEvent('routine.deleted', (e) => e.id === r.id);
  assert.equal((await c.raw('routines.run', { id: r.id })).error?.code, 'not_found');
});

test('triggerDue starts a task that completes with task.done', async () => {
  const r = await mk({ name: 'due', prompt: 'ping' });
  assert.deepEqual(await svc().triggerDue(new Date()), []); // not yet due
  const started = await svc().triggerDue(future());
  const mine = started.find((t) => t.routineId === r.id);
  assert.ok(mine);
  assert.equal(mine.status, 'running');
  const done = await c.waitEvent('task.done', (e) => e.task.id === mine.id);
  assert.equal(done.task.status, 'done');
  assert.equal(done.task.summary, 'Echo: ping');
  const s = await c.request('sessions.get', { id: done.task.sessionId });
  assert.equal(s.session.background, true);
  assert.equal(s.session.permissionMode, 'plan');
  const after = (await c.request('routines.list')).find((x) => x.id === r.id);
  assert.ok(after);
  assert.ok(after.lastRunAt);
  assert.ok(new Date(must(after.nextRunAt, 'nextRunAt')).getTime() > future().getTime());
  const listed = await c.request('tasks.list', { routineId: r.id });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.status, 'done');
  assert.equal((await c.request('tasks.get', { id: mine.id })).id, mine.id);
});

test('the skip policy skips while the previous task runs and the queue policy queues', async () => {
  const r = await mk({ name: 'skipper', prompt: '[slow] go', concurrency: 'skip' });
  const first = await run(r.id);
  assert.equal(first.status, 'running');
  const second = await c.request('routines.run', { id: r.id });
  assert.equal('skipped' in second && second.skipped, true);
  assert.equal((await c.request('tasks.list', { routineId: r.id })).length, 1);
  await c.waitEvent('task.done', (e) => e.task.id === first.id, 15_000);

  const q = await mk({ name: 'queuer', prompt: '[slow] go', concurrency: 'queue' });
  const t1 = await run(q.id);
  const t2 = await run(q.id);
  assert.equal(t2.status, 'queued');
  assert.equal((await c.waitEvent('task.updated', (e) => e.task.id === t2.id)).task.status, 'queued');
  await c.waitEvent('task.done', (e) => e.task.id === t1.id, 15_000);
  assert.ok((await c.waitEvent('task.updated', (e) => e.task.id === t2.id && e.task.status === 'running')).task.sessionId);
  const d2 = await c.waitEvent('task.done', (e) => e.task.id === t2.id, 15_000);
  assert.equal(d2.task.status, 'done');
  assert.ok(d2.task.sessionId);
});

test('manual tasks.start; limit error marks task error; defaults to plan mode', async () => {
  const t = await c.request('tasks.start', { profileId: 'a', cwd, prompt: '[limit] now' });
  const done = await c.waitEvent('task.done', (e) => e.task.id === t.id);
  assert.equal(done.task.status, 'error');
  const ok = await c.request('tasks.start', { profileId: 'a', cwd, prompt: 'fine', permissionMode: 'bypass' });
  const d2 = await c.waitEvent('task.done', (e) => e.task.id === ok.id);
  assert.equal(d2.task.status, 'done');
  assert.equal((await c.request('sessions.get', { id: d2.task.sessionId })).session.permissionMode, 'bypass');
  assert.equal((await c.raw('tasks.start', { profileId: 'nope', prompt: 'x' })).error?.code, 'not_found');
});

test('bad cwd at schedule time records an error task instead of throwing', async () => {
  const r = await mk({ name: 'badcwd', cwd: '/definitely/not/allowed' });
  const started = await svc().triggerDue(future());
  const t = started.find((x) => x.routineId === r.id);
  assert.equal(t?.status, 'error');
});
