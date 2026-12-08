import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Module } from '../src/core/app.ts';
import { agentsModule } from '../src/modules/agents.ts';
import { MODULES } from '../src/modules/index.ts';
import { connect, must, startTestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

test('after a restart, an agent whose running job died goes on with its waiting job', { timeout: 30_000 }, async () => {
  const first = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/restart' });
  });
  await first.app.secrets.set('keychain:ezai/restart', 'dummy');
  const cwd = join(first.home, 'proj');
  mkdirSync(cwd);
  const c = await connect(first);
  let dead: { id: string };
  let waiting: { id: string };
  let a: { id: string };
  try {
    a = await c.request('agents.create', { name: 'Restarted', profileId: 'a', cwd });
    await c.request('agents.update', { id: a.id, paused: true });
    dead = await c.request('agents.jobCreate', { agentId: a.id, title: 'was running' });
    waiting = await c.request('agents.jobCreate', { agentId: a.id, title: 'waits' });
  } catch (e) {
    await first.stop();
    throw e;
  } finally {
    c.close();
  }
  // the daemon went away while the first job ran
  first.app.db.prepare("UPDATE agent_jobs SET status = 'running', task_id = 'gone' WHERE id = ?").run(dead.id);
  first.app.db.prepare('UPDATE agents SET paused = 0 WHERE id = ?').run(a.id);
  await first.stop('stop', true);

  // a start hook before the agents' one that takes longer than a second, as reattaching session hosts can
  const slowStart: Module = {
    name: 'slow-start',
    init(app) {
      app.onStart(() => new Promise((r) => setTimeout(r, 1500)));
    },
  };
  const at = MODULES.indexOf(agentsModule);
  const second = await startTestDaemon(undefined, {
    home: first.home,
    modules: [...MODULES.slice(0, at), slowStart, ...MODULES.slice(at)],
  });
  try {
    const status = (id: string) => must(second.app.db.prepare('SELECT status FROM agent_jobs WHERE id = ?').get(id), 'job row').status;
    assert.equal(status(dead.id), 'error');
    const until = Date.now() + 5000;
    while (status(waiting.id) === 'todo' && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    assert.notEqual(status(waiting.id), 'todo');
  } finally {
    await second.stop();
  }
});
