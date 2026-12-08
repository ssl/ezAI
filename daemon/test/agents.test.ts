import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildPrompt } from '../src/modules/agents.ts';
import { connect, must, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

let td: TestDaemon;
let c: TestClient;
let cwd: string;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/ag1' });
  });
  await td.app.secrets.set('keychain:ezai/ag1', 'dummy');
  cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

const mk = (extra: object = {}) =>
  c.request('agents.create', { name: 'Reviewer', role: 'QA', instructions: 'Be strict.', profileId: 'a', cwd, ...extra });
const job = (agentId: string, title: string, description = '') => c.request('agents.jobCreate', { agentId, title, description });
const jobEvent = (id: string, status: string) => c.waitEvent('agent.job', (e) => e.job.id === id && e.job.status === status);
const agentById = async (id: string) =>
  must(
    (await c.request('agents.list')).find((x) => x.id === id),
    `agent ${id}`,
  );

test('buildPrompt carries brief, job and reviewer feedback', () => {
  const p = buildPrompt(
    { name: 'Rev', role: 'QA', instructions: 'Be strict.' },
    { title: 'Check login', description: 'See auth.ts', feedback: 'Also test logout' },
  );
  for (const s of ['"Rev"', 'QA', 'Be strict.', 'Check login', 'See auth.ts', 'Also test logout']) assert.ok(p.includes(s), s);
  assert.ok(!buildPrompt({ name: 'Rev', role: '', instructions: '' }, { title: 'T', description: '', feedback: '' }).includes('feedback'));
});

test('create validates the profile, and an agent can be updated and deleted', async () => {
  const a = await mk();
  assert.equal(a.status, 'idle');
  assert.equal(a.permissionMode, 'accept-edits');
  assert.equal(a.open, 0);
  assert.equal((await c.raw('agents.create', { name: 'x', profileId: 'zzz' })).error?.code, 'not_found');
  const u = await c.request('agents.update', { id: a.id, name: 'Lead', role: 'Tech lead' });
  assert.equal(u.name, 'Lead');
  assert.equal(u.role, 'Tech lead');
  assert.equal(u.instructions, 'Be strict.');
  assert.equal((await c.waitEvent('agent.updated', (e) => e.agent.id === a.id && e.agent.name === 'Lead')).agent.role, 'Tech lead');
  assert.ok((await c.request('agents.list')).some((x) => x.id === a.id));
  await c.request('agents.delete', { id: a.id });
  await c.waitEvent('agent.deleted', (e) => e.id === a.id);
  assert.equal((await c.raw('agents.update', { id: a.id, name: 'n' })).error?.code, 'not_found');
});

test('a job runs as a background session and lands in review; approve finishes it', async () => {
  const a = await mk();
  const j = await job(a.id, 'Check login', 'See auth.ts');
  assert.equal(j.status, 'todo');
  const review = await jobEvent(j.id, 'review');
  const result = must(review.job.result, 'job result');
  assert.ok(result.includes('Check login') && result.includes('Be strict.'));
  const s = await c.request('sessions.get', { id: review.job.sessionId });
  assert.equal(s.session.background, true);
  assert.equal(s.session.permissionMode, 'accept-edits');
  assert.equal((await agentById(a.id)).status, 'idle');
  const done = await c.request('agents.jobDecide', { id: j.id, decision: 'approve' });
  assert.equal(done.status, 'done');
  assert.equal((await c.raw('agents.jobDecide', { id: j.id, decision: 'approve' })).error?.code, 'bad_request');
});

test('revise needs feedback, sends the job back and the agent gets the feedback', async () => {
  const a = await mk();
  const j = await job(a.id, 'Write notes');
  await jobEvent(j.id, 'review');
  assert.equal((await c.raw('agents.jobDecide', { id: j.id, decision: 'revise' })).error?.code, 'bad_request');
  await c.request('agents.jobDecide', { id: j.id, decision: 'revise', note: 'Add a summary line' });
  const again = await jobEvent(j.id, 'review');
  assert.ok(must(again.job.result, 'job result').includes('Add a summary line'));
  assert.equal(again.job.feedback, 'Add a summary line');
});

test('a paused agent keeps its job in todo until resumed; jobs run one at a time in order', async () => {
  const a = await mk({ name: 'Paused one' });
  await c.request('agents.update', { id: a.id, paused: true });
  const j1 = await job(a.id, 'first');
  const j2 = await job(a.id, 'second');
  // an agent that came later is already at work: the paused one had its turn and let it pass
  const other = await mk({ name: 'Not paused' });
  await jobEvent((await job(other.id, 'goes ahead')).id, 'running');
  assert.deepEqual((await c.request('agents.jobs', { agentId: a.id })).map((x) => x.status).sort(), ['todo', 'todo']);
  assert.equal((await agentById(a.id)).status, 'paused');
  await c.request('agents.update', { id: a.id, paused: false });
  const r1 = await jobEvent(j1.id, 'review');
  const r2 = await jobEvent(j2.id, 'review');
  assert.ok(must(r2.job.startedAt, 'startedAt') >= must(r1.job.endedAt, 'endedAt')); // the second job only starts once the first is out of the way
});

test('a job that cannot start shows as error and can be retried or deleted', async () => {
  const a = await mk({ name: 'Broken', cwd: join(td.home, 'nope') });
  const j = await job(a.id, 'doomed');
  const err = await jobEvent(j.id, 'error');
  assert.ok(err.job.result);
  assert.equal((await c.raw('agents.jobRetry', { id: j.id })).error, undefined);
  await jobEvent(j.id, 'error');
  await c.request('agents.jobDelete', { id: j.id });
  assert.equal((await c.waitEvent('agent.jobDeleted', (e) => e.id === j.id)).agentId, a.id);
  assert.equal((await c.waitEvent('agent.updated', (e) => e.agent.id === a.id && e.agent.open === 0)).agent.status, 'idle');
  assert.equal((await c.request('agents.jobs', { agentId: a.id })).length, 0);
});

test('after a job that cannot start, the agent goes on with the next job in its queue', async () => {
  const a = await mk({ name: 'Broken queue', cwd: join(td.home, 'nope') });
  // both jobs wait before the agent starts, so only the pump itself can get to the second one
  await c.request('agents.update', { id: a.id, paused: true });
  const j1 = await job(a.id, 'doomed one');
  const j2 = await job(a.id, 'doomed two');
  await c.request('agents.update', { id: a.id, paused: false });
  await jobEvent(j1.id, 'error');
  await jobEvent(j2.id, 'error');
});

test('a job whose task disappears ends as error instead of running forever, and the agent goes on', async () => {
  const a = await mk({ name: 'Lost task' });
  const j1 = await job(a.id, '[slow] lose me');
  await jobEvent(j1.id, 'running');
  const j2 = await job(a.id, 'next in line');
  const { task_id } = must(td.app.db.prepare('SELECT task_id FROM agent_jobs WHERE id = ?').get(j1.id), 'job row');
  td.app.db.prepare('DELETE FROM tasks WHERE id = ?').run(must(task_id, 'task id'));
  const failed = await jobEvent(j1.id, 'error');
  assert.match(must(failed.job.result, 'result'), /unknown task/);
  await jobEvent(j2.id, 'review');
});

test('an agent with a running job cannot be deleted until the job is over', async () => {
  const a = await mk({ name: 'Busy' });
  const j = await job(a.id, '[slow] keep going');
  await jobEvent(j.id, 'running');
  assert.equal((await c.raw('agents.delete', { id: a.id })).error?.code, 'bad_request');
  assert.ok((await c.request('agents.list')).some((x) => x.id === a.id));
  await jobEvent(j.id, 'review');
  await c.request('agents.delete', { id: a.id });
});

test('agent tasks are tagged so the web can skip their "task done" toast', async () => {
  const a = await mk({ name: 'Tagged' });
  const j = await job(a.id, 'tag me');
  const done = await c.waitEvent('task.done', (e) => e.task.agentId === a.id);
  assert.equal(done.task.status, 'done');
  await jobEvent(j.id, 'review');
});
