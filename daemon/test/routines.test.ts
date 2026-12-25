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

const placed = async (sid: string) => {
  const s = must((await c.request('sessions.list')).find((x) => x.id === sid));
  return s.hidden ? 'hidden' : s.archived ? 'archive' : 'list';
};
const ran = async (id: string) => {
  const task = await run(id);
  await c.waitEvent('task.done', (e) => e.task.id === task.id);
  return task.sessionId;
};

test('sessions: a run goes in the list unless the routine says archive or hidden', async () => {
  const plain = await mk();
  assert.equal(plain.sessions, 'list');
  assert.equal(await placed(await ran(plain.id)), 'list');
  for (const place of ['archive', 'hidden'] as const) {
    const r = await mk({ sessions: place });
    assert.equal(r.sessions, place);
    const sid = await ran(r.id);
    assert.equal(await placed(sid), place);
    assert.ok(!(await c.request('master.status')).sessions.some((x) => x.id === sid), 'nor on the Master screen');
    assert.equal((await c.request('tasks.list', { routineId: r.id }))[0]?.sessionId, sid, 'the routine leads to it');
  }
  assert.equal(
    (await c.raw('routines.create', { name: 'x', cron: '* * * * *', profileId: 'a', prompt: 'p', sessions: 'attic' })).error?.code,
    'bad_request',
  );
});

test('sessions: another choice takes the earlier runs along, but not one the user put elsewhere, and keeps their time', async () => {
  const r = await mk();
  const [moved, kept] = [await ran(r.id), await ran(r.id)];
  await c.request('sessions.update', { id: kept, archived: true });
  const before = (await c.request('sessions.list')).find((x) => x.id === moved)?.updatedAt;
  await c.request('routines.update', { id: r.id, name: 'renamed' });
  assert.equal(await placed(moved), 'list');
  await c.request('routines.update', { id: r.id, sessions: 'hidden' });
  assert.deepEqual([await placed(moved), await placed(kept)], ['hidden', 'archive']);
  assert.equal((await c.request('sessions.list')).find((x) => x.id === moved)?.updatedAt, before);

  // taken out by hand, it stays in the list; the rest goes to the archive with the routine
  const second = await ran(r.id);
  await c.request('sessions.update', { id: moved, hidden: false });
  await c.request('routines.delete', { id: r.id });
  assert.deepEqual([await placed(moved), await placed(second)], ['list', 'archive']);
});

test('sessions: a hidden run still asks for approval, and a queued run goes where the routine says when it starts', async () => {
  const r = await mk({ sessions: 'hidden', permissionMode: 'ask', prompt: 'go [tool]', concurrency: 'queue' });
  const first = await run(r.id);
  const asked = await c.waitEvent('session.approval', (e) => e.sid === first.sessionId);
  const queued = await run(r.id);
  assert.equal(queued.status, 'queued');
  await c.request('routines.update', { id: r.id, sessions: 'archive' });
  await c.request('sessions.approve', { id: first.sessionId, aid: asked.aid, allow: true });
  const next = await c.waitEvent('session.approval', (e) => e.sid !== first.sessionId);
  assert.equal(await placed(next.sid), 'archive');
  await c.request('sessions.approve', { id: next.sid, aid: next.aid, allow: false });
  await c.waitEvent('task.done', (e) => e.task.id === queued.id);
});
