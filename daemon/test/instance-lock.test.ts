// One daemon per home: a second start changes nothing, and a lock whose process is gone does not block the next start.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { type Module, silentLogger } from '../src/core/app.ts';
import { rows } from '../src/core/db.ts';
import { startDaemon } from '../src/daemon.ts';
import { AlreadyRunningError, acquireInstanceLock, instanceLockHolder } from '../src/lib/instance-lock.ts';
import { fakeGit } from './fakes/fake-git.ts';
import { connect, startTestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines({ chat: true });

const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});
function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'ezai-lock-'));
  homes.push(home);
  return home;
}
const lockFile = (home: string) => join(home, 'daemon.lock');
/** A pid that belonged to a process that has exited. */
const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid;

/** A start on `home` as the CLI does it: the config comes from the home. */
function startOn(home: string, modules?: Module[]) {
  process.env.EZAI_HOME = home;
  process.env.EZAI_SECRETS = 'file';
  return startDaemon({ port: 0, logger: silentLogger, modules, update: { run: fakeGit().run, root: home } });
}

/** What a start that must be refused throws; one that starts anyway is stopped, so it cannot keep the test process alive. */
async function refusedStart(home: string): Promise<unknown> {
  let d: Awaited<ReturnType<typeof startOn>>;
  try {
    d = await startOn(home);
  } catch (e) {
    return e;
  }
  await d.stop('detach');
  throw new Error('a second daemon started on a live home');
}

test('a second start on a live home fails before it touches the database, the sessions or the tasks', async () => {
  const d = await startTestDaemon();
  const c = await connect(d);
  try {
    const s = await c.request('sessions.create', { kind: 'chat', profileId: 'local', prompt: 'hello' });
    await c.waitEvent('session.updated', (e) => e.session.id === s.id && e.session.status === 'idle');
    // what a second daemon would take for work that was cut off: a running session it has no turn for, and a queued task
    d.app.db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(s.id);
    d.app.db.prepare("INSERT INTO tasks (id, session_id, status) VALUES ('t1', ?, 'queued')").run(s.id);
    const snapshot = () =>
      JSON.stringify(
        ['sessions', 'session_messages', 'tasks', '_migrations'].map((table) => rows(d.app.db, `SELECT * FROM ${table} ORDER BY rowid`)),
      );
    const before = snapshot();
    const lock = readFileSync(lockFile(d.home), 'utf8');
    const refused = await refusedStart(d.home);
    assert.ok(refused instanceof AlreadyRunningError && refused.message.includes(`pid ${process.pid}`), String(refused));
    assert.equal(snapshot(), before);
    assert.equal(readFileSync(lockFile(d.home), 'utf8'), lock);
    assert.equal(c.events.filter((e) => e.ev === 'session.message' && e.message.role === 'system').length, 0);
    // the first daemon still serves
    assert.equal((await c.request('sessions.get', { id: s.id })).messages.length, 2);
    d.app.db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(s.id);
    d.app.db.prepare("DELETE FROM tasks WHERE id = 't1'").run();
  } finally {
    c.close();
    await d.stop();
  }
});

test('stop releases the lock and can be called twice; the home starts again afterwards', async () => {
  const home = tempHome();
  const d = await startOn(home);
  assert.equal(instanceLockHolder(home)?.pid, process.pid);
  await Promise.all([d.stop(), d.stop('detach')]);
  await d.stop();
  assert.equal(existsSync(lockFile(home)), false);
  assert.equal(instanceLockHolder(home), null);
  const again = await startOn(home);
  await again.stop();
});

test('a start that fails releases the lock', async () => {
  const home = tempHome();
  const broken: Module = {
    name: 'broken',
    init() {
      throw new Error('init failed');
    },
  };
  await assert.rejects(startOn(home, [broken]), /init failed/);
  assert.equal(existsSync(lockFile(home)), false);
});

test('a lock left by a process that is gone is taken over', async () => {
  const home = tempHome();
  writeFileSync(lockFile(home), JSON.stringify({ pid: deadPid(), started: null, id: 'gone' }));
  assert.equal(instanceLockHolder(home), null);
  const d = await startOn(home);
  assert.equal(instanceLockHolder(home)?.pid, process.pid);
  await d.stop();
});

test('a pid that went to another process, or a file that is not a lock, does not hold the home', () => {
  const home = tempHome();
  for (const stale of [JSON.stringify({ pid: process.pid, started: 'Mon Jan  1 00:00:00 1990', id: 'reused' }), 'not json', '']) {
    writeFileSync(lockFile(home), stale);
    assert.equal(instanceLockHolder(home), null);
    const lock = acquireInstanceLock(home);
    assert.throws(() => acquireInstanceLock(home), AlreadyRunningError);
    lock.release();
    lock.release();
    assert.equal(existsSync(lockFile(home)), false);
  }
});

test('releasing a lock that another start has taken over leaves that one in place', () => {
  const home = tempHome();
  const first = acquireInstanceLock(home);
  const other = JSON.stringify({ pid: process.pid, started: null, id: 'other' });
  writeFileSync(lockFile(home), other);
  first.release();
  assert.equal(readFileSync(lockFile(home), 'utf8'), other);
});
