import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { silentLogger } from '../src/core/app.ts';
import { defaultConfig, saveConfig } from '../src/core/config.ts';
import { type RunningDaemon, startDaemon } from '../src/daemon.ts';
import type { Run } from '../src/lib/run.ts';
import { readUpdateState, writeUpdateState } from '../src/supervisor.ts';
import { type FakeGit, type FakeGitScript, fakeGit } from './fakes/fake-git.ts';
import { fakeEngines } from './fakes/index.ts';
import { connect, killSessionHosts, must, partText, RequestError, TEST_HOST_ENTRY, type TestClient } from './helpers.ts';

const HEAD = 'a'.repeat(40);
const NEW = 'c'.repeat(40);
const INCOMING = [
  { sha: NEW, subject: 'Fix the sidebar' },
  { sha: 'b'.repeat(40), subject: 'Add the update panel' },
];

const DIST = 'daemon/dist/daemon/src/cli.js';

let home: string;
const homes: string[] = [];
/** Homes of daemons with session hosts: those are detached processes, killed after the last test. */
const hostHomes: string[] = [];
let daemon: RunningDaemon | undefined;
let client: TestClient | undefined;

/** A daemon whose update commands all go to a scripted git: no real git or npm runs. */
async function boot(
  script: FakeGitScript,
  opts: {
    restart?: (o: { supervisor: boolean }) => void;
    /** The trial start waits for this, so a test can act while the update is being applied. */
    hold?: Promise<void>;
    autoCheck?: { firstMs: number };
    entry?: string;
    /** An account 'a' on the scripted engines; 'hosts': its code sessions run in session hosts. */
    sessions?: boolean | 'hosts';
  } = {},
): Promise<{ git: FakeGit; c: TestClient; d: RunningDaemon }> {
  home = mkdtempSync(join(tmpdir(), 'ezai-update-'));
  (opts.sessions === 'hosts' ? hostHomes : homes).push(home);
  process.env.EZAI_HOME = home;
  process.env.EZAI_SECRETS = 'file';
  const config = defaultConfig(0);
  if (opts.sessions) {
    config.fileRoots = [home];
    config.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/update-a' });
  }
  saveConfig(config);
  const git = fakeGit(script);
  const run: Run = async (cmd, args, o) => {
    if (args.includes('preflight')) await opts.hold;
    return git.run(cmd, args, o);
  };
  const d = await startDaemon({
    config,
    port: 0,
    logger: silentLogger,
    ...(opts.sessions ? { engines: fakeEngines() } : {}),
    ...(opts.sessions === 'hosts' ? { sessionHosts: { entry: TEST_HOST_ENTRY } } : {}),
    update: { run, root: home, restart: opts.restart, autoCheck: opts.autoCheck, ...(opts.entry ? { entry: opts.entry } : {}) },
  });
  if (opts.sessions) await d.app.secrets.set('keychain:ezai/update-a', 'dummy');
  daemon = d;
  const c = await connect({ wsUrl: `ws://127.0.0.1:${d.http.port}/ws`, token: d.token });
  client = c;
  return { git, c, d };
}

afterEach(async () => {
  client?.close();
  await daemon?.stop();
  daemon = undefined;
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});
after(() => killSessionHosts(...hostHomes));

/** A promise and the function that settles it. */
function gate(): { open: () => void; opened: Promise<void> } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}
const refused = (why: RegExp) => (e: unknown) => e instanceof RequestError && e.code === 'unavailable' && why.test(e.message);

test('hello and /healthz carry the commit the daemon serves; null outside a git checkout', async () => {
  const { c, d } = await boot({});
  assert.equal((await c.request('hello')).rev, HEAD);
  assert.equal((await fetch(`${d.url}/healthz`).then((r) => r.json())).rev, HEAD);
  c.close();
  await d.stop();
  const other = await boot({ notGit: true });
  assert.equal((await other.c.request('hello')).rev, null);
  assert.deepEqual(await other.c.request('update.check'), {
    state: 'not_git',
    rev: null,
    behind: 0,
    commits: [],
    checkedAt: (await other.c.request('update.status')).checkedAt,
    supervised: false,
    manualRestart: false,
    applying: false,
  });
});

test('update.status answers from memory, update.check asks origin', async () => {
  const { c, git } = await boot({ incoming: INCOMING });
  const before = await c.request('update.status');
  assert.deepEqual([before.state, before.rev, before.behind, before.checkedAt], ['ok', HEAD, 0, null]);
  assert.ok(!git.calls.some((call) => call.startsWith('git fetch')));
  const checked = await c.request('update.check');
  assert.deepEqual([checked.state, checked.behind, checked.commits], ['ok', 2, INCOMING]);
  assert.ok(checked.checkedAt);
  assert.deepEqual(await c.request('update.status'), checked);
});

test('a check the daemon runs on its own tells the clients when it finds an update', async () => {
  const { c } = await boot({ incoming: INCOMING }, { autoCheck: { firstMs: 50 } });
  const { ev: _name, ...told } = await c.waitEvent('update.status');
  assert.deepEqual([told.state, told.behind, told.commits], ['ok', 2, INCOMING]);
  assert.ok(told.checkedAt);
  assert.deepEqual(await c.request('update.status'), told);
});

test('update.check: reasons not to update are states, a failed fetch is an error', async () => {
  assert.equal((await (await boot({ dirty: true, incoming: INCOMING })).c.request('update.check')).state, 'dirty');
  client?.close();
  await daemon?.stop();
  const { c } = await boot({ fail: { 'git fetch': 'fatal: no network' } });
  await assert.rejects(
    c.request('update.check'),
    (e) => e instanceof RequestError && e.code === 'unavailable' && /no network/.test(e.message),
  );
  assert.equal((await c.request('update.status')).checkedAt, null);
});

test('update.apply of web-only changes: no restart, the rev moves, clients are told to reload', async () => {
  const { c, d } = await boot({ incoming: INCOMING, changed: ['web/app.js', 'docs/protocol.md'] });
  const status = await c.request('update.apply');
  assert.deepEqual([status.state, status.rev, status.behind, status.applying, status.manualRestart], ['ok', NEW, 0, false, false]);
  assert.deepEqual({ ...status.last, at: undefined }, { at: undefined, from: HEAD, to: NEW, result: 'updated' });
  assert.deepEqual(
    c.eventsOf('update.progress').map((e) => e.phase),
    ['fetch', 'merge', 'preflight'],
  );
  const applied = await c.waitEvent('update.applied');
  assert.deepEqual(applied, { ev: 'update.applied', rev: NEW, web: true, desktop: false, daemon: false });
  assert.equal(d.app.rev, NEW);
  assert.equal((await c.request('hello')).rev, NEW);
  assert.equal(readUpdateState(home)?.pending, false);
});

test('update.apply of daemon changes under a supervisor: leaves a pending state and asks for the restart after replying', async () => {
  let asked: { supervisor: boolean } | undefined;
  let restarted = () => {};
  const restart = new Promise<void>((resolve) => {
    restarted = resolve;
  });
  const { c, d } = await boot(
    { incoming: INCOMING, changed: ['daemon/src/daemon.ts', 'package-lock.json', 'desktop/main.cjs'] },
    {
      restart: (o) => {
        asked = o;
        restarted();
      },
    },
  );
  assert.equal((await c.request('update.status')).supervised, true);
  const status = await c.request('update.apply');
  assert.equal(asked, undefined); // the reply went out first
  assert.equal(status.last, undefined); // the supervisor settles the result once the new daemon runs
  const applied = await c.waitEvent('update.applied');
  // a new lockfile can bring new versions of the web app's libraries, so the page reloads too
  assert.deepEqual(applied, { ev: 'update.applied', rev: NEW, web: true, desktop: true, daemon: true });
  assert.deepEqual(
    c.eventsOf('update.progress').map((e) => e.phase),
    ['fetch', 'merge', 'install', 'preflight', 'restart'],
  );
  await restart;
  assert.deepEqual(asked, { supervisor: false });
  const state = readUpdateState(home);
  assert.deepEqual([state?.from, state?.to, state?.lockChanged, state?.pending, state?.result], [HEAD, NEW, true, true, undefined]);
  // this daemon still runs the old code until the supervisor replaces it
  assert.equal(d.app.rev, HEAD);
});

test('update.apply tells the supervisor when its own code changed', async () => {
  const restart = gate();
  let asked: { supervisor: boolean } | undefined;
  const { c } = await boot(
    { incoming: INCOMING, changed: ['daemon/src/supervisor.ts'] },
    {
      restart: (o) => {
        asked = o;
        restart.open();
      },
    },
  );
  await c.request('update.apply');
  await restart.opened;
  assert.deepEqual(asked, { supervisor: true });
});

test('a daemon that runs from the build output compiles the update, tries the compiled CLI and notes the rebuild for a rollback', async () => {
  const { c, git } = await boot({ incoming: INCOMING, changed: ['daemon/src/daemon.ts'] }, { restart: () => {}, entry: DIST });
  await c.request('update.apply');
  assert.deepEqual(
    git.calls.filter((call) => /^(npm|node) /.test(call)),
    ['npm run build', `node ${DIST} preflight`],
  );
  assert.deepEqual(
    c.eventsOf('update.progress').map((e) => e.phase),
    ['fetch', 'merge', 'install', 'preflight', 'restart'],
  );
  const state = readUpdateState(home);
  assert.deepEqual([state?.pending, state?.lockChanged, state?.rebuild], [true, false, true]);
});

test('no session starts while an update is applied, nor after one this daemon cannot restart for', async () => {
  const trial = gate();
  const { c, d } = await boot({ incoming: INCOMING, changed: ['daemon/src/daemon.ts'] }, { hold: trial.opened, sessions: true });
  const create = (prompt: string) => c.request('sessions.create', { kind: 'code', profileId: 'a', cwd: home, prompt });
  const idle = async (sid: string) => assert.equal((await d.app.service('sessions').wait(sid)).status, 'idle');
  const before = await create('before the update');
  await idle(before.id);
  const running = await create('[long] across the update');
  await c.waitEvent('session.delta', (e) => e.sid === running.id);
  assert.equal(d.app.service('update').blocked(), null);

  const applied = c.request('update.apply');
  await c.waitEvent('update.progress', (e) => e.phase === 'preflight');
  await assert.rejects(create('during the update'), refused(/update in progress/));
  await assert.rejects(c.request('sessions.send', { id: before.id, prompt: 'during the update' }), refused(/update in progress/));
  // refused before anything was stored: no session, no message without an answer
  assert.equal((await c.request('sessions.list')).length, 2);
  assert.equal((await c.request('sessions.get', { id: before.id })).messages.length, 2);
  // the turn that was running goes on
  trial.open();
  assert.equal((await applied).manualRestart, true);
  await idle(running.id);
  assert.equal((await c.request('sessions.get', { id: running.id })).messages.at(-1)?.role, 'assistant');

  await assert.rejects(create('after the update'), refused(/restart needed/));
  await assert.rejects(c.request('sessions.send', { id: before.id, prompt: 'after the update' }), refused(/restart needed/));
  assert.equal((await c.request('sessions.list')).length, 2);
});

test('an update of web files only, or one that changed nothing, blocks no session', async () => {
  const { c, d, git } = await boot({ incoming: INCOMING, changed: ['web/app.js'] }, { sessions: true });
  await c.request('update.apply');
  assert.equal(d.app.service('update').blocked(), null);
  git.reset();
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd: home, prompt: 'hello' });
  assert.equal((await d.app.service('sessions').wait(s.id)).status, 'idle');
});

test('between an update and the restart by the supervisor no session starts', async () => {
  const restart = gate();
  const { c, d } = await boot({ incoming: INCOMING, changed: ['daemon/src/daemon.ts'] }, { restart: () => restart.open(), sessions: true });
  await c.request('update.apply');
  const create = () => c.request('sessions.create', { kind: 'code', profileId: 'a', cwd: home, prompt: 'hello' });
  await assert.rejects(create(), refused(/update in progress/));
  await restart.opened;
  // the supervisor's restart is on its way: still nothing new
  assert.match(d.app.service('update').blocked() ?? '', /^update in progress/);
});

test('a session host that dies while an update is applied is not replaced by one on the new code', async () => {
  const trial = gate();
  const { c, d } = await boot({ incoming: INCOMING, changed: ['daemon/src/host/run-host.ts'] }, { hold: trial.opened, sessions: 'hosts' });
  // the language of a fresh home follows the locale of the machine
  await c.request('settings.update', { language: 'en' });
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd: home, prompt: '[long] hello' });
  await c.waitEvent('session.delta', (e) => e.sid === s.id);
  const pids = () => d.app.db.prepare('SELECT pid FROM session_hosts WHERE session_id = ?').all(s.id);
  const pid = Number(must(pids()[0]).pid);
  const applied = c.request('update.apply');
  await c.waitEvent('update.progress', (e) => e.phase === 'preflight');
  process.kill(pid, 'SIGKILL');
  const note = await c.waitEvent('session.message', (e) => e.sid === s.id && e.message.role === 'system');
  assert.match(partText(note.message.parts[0]), /^⚠ This turn was interrupted while ezAI was being updated\./);
  assert.equal((await d.app.service('sessions').wait(s.id)).status, 'idle');
  // no new host, and the turn was not run again
  assert.deepEqual(pids(), []);
  const { messages } = await c.request('sessions.get', { id: s.id });
  assert.equal(messages.at(-1)?.id, note.message.id);
  trial.open();
  await applied;
});

test('update.apply: a rollback that fails is reported, the checkout is asked again, and no session starts on what is left', async () => {
  const { c, d, git } = await boot(
    {
      incoming: INCOMING,
      changed: ['daemon/src/daemon.ts'],
      fail: { 'node daemon': 'Error: boom', 'git reset': 'error: Entry daemon/src/daemon.ts not uptodate. Cannot merge.' },
    },
    { restart: () => assert.fail('must not restart'), sessions: true },
  );
  const status = await c.request('update.apply');
  assert.equal(status.last?.result, 'rollback_failed');
  assert.match(status.last?.error ?? '', /did not start: Error: boom; git reset --keep a{12} failed: error: Entry/);
  // the checkout stayed on the new commit, and the status says what git says now, not what was true before
  assert.equal(git.head(), NEW);
  assert.deepEqual([status.rev, status.behind, status.applying], [NEW, 0, false]);
  assert.equal(git.calls.filter((call) => call === 'git fetch origin main').length, 2);
  assert.deepEqual(c.eventsOf('update.applied'), []);
  assert.equal(readUpdateState(home)?.pending, false);
  // this daemon still runs the old code
  assert.equal(d.app.rev, HEAD);
  await assert.rejects(
    c.request('sessions.create', { kind: 'code', profileId: 'a', cwd: home, prompt: 'hello' }),
    refused(/restart needed: an update failed/),
  );
});

test('update.check and update.apply: an answer of git that cannot be compared is an error and changes nothing', async () => {
  const { c, git } = await boot({ incoming: INCOMING, count: 'fatal: bad revision\n' });
  const unreadable = (e: unknown) =>
    e instanceof RequestError && e.code === 'unavailable' && /could not compare with origin\/main: fatal: bad revision/.test(e.message);
  await assert.rejects(c.request('update.check'), unreadable);
  await assert.rejects(c.request('update.apply'), unreadable);
  const status = await c.request('update.status');
  assert.deepEqual([status.checkedAt, status.applying, status.last], [null, false, undefined]);
  assert.ok(!git.calls.some((call) => /^(git (merge|reset)|npm|node) /.test(call)));
});

test('update.apply of daemon changes without a supervisor: applied, and the status asks for a manual restart', async () => {
  const { c } = await boot({ incoming: INCOMING, changed: ['daemon/src/daemon.ts', 'web/app.js'] });
  const status = await c.request('update.apply');
  assert.deepEqual([status.supervised, status.manualRestart, status.last?.result], [false, true, 'updated']);
  // the daemon does not restart, so the client must not wait for one
  assert.deepEqual(await c.waitEvent('update.applied'), { ev: 'update.applied', rev: NEW, web: true, desktop: false, daemon: false });
});

test('update.apply: a failed preflight is rolled back, reported in the status, and not announced as applied', async () => {
  const { c, git, d } = await boot(
    { incoming: INCOMING, changed: ['daemon/src/daemon.ts'], fail: { 'node daemon': 'Error: boom' } },
    { restart: () => assert.fail('must not restart') },
  );
  const status = await c.request('update.apply');
  assert.deepEqual(
    [status.rev, status.behind, status.last?.result, status.last?.error],
    [HEAD, 2, 'preflight_failed', 'the new version did not start: Error: boom'],
  );
  assert.equal(git.head(), HEAD);
  assert.equal(d.app.rev, HEAD);
  const progress = c.eventsOf('update.progress');
  assert.deepEqual(
    progress.map((e) => e.phase),
    ['fetch', 'merge', 'preflight', 'rollback'],
  );
  assert.match(progress.at(-1)?.message ?? '', /Error: boom/);
  assert.deepEqual(c.eventsOf('update.applied'), []);
  // no restart is on its way either, and sessions start
  assert.equal(d.app.service('update').blocked(), null);
});

test('update.apply: a checkout that cannot update answers with its state and touches nothing', async () => {
  const { c, git } = await boot({ incoming: INCOMING, ahead: 1 });
  const status = await c.request('update.apply');
  assert.deepEqual([status.state, status.behind, status.last], ['diverged', 2, undefined]);
  assert.ok(!git.calls.some((call) => /^(git (merge|reset)|npm|node) /.test(call)));
  assert.equal(readUpdateState(home), null);
});

test('update.apply: a refused merge is an error; a second apply during one is a conflict', async () => {
  const { c } = await boot({ incoming: INCOMING, fail: { 'git merge': 'fatal: Not possible to fast-forward' } });
  await assert.rejects(c.request('update.apply'), (e) => e instanceof RequestError && e.code === 'unavailable');
  assert.equal((await c.request('update.status')).applying, false);
  client?.close();
  await daemon?.stop();

  // the trial start waits, so the second request arrives during the first
  const trial = gate();
  const second = await boot({ incoming: INCOMING, changed: ['web/app.js'] }, { hold: trial.opened });
  const first = second.c.request('update.apply');
  await second.c.waitEvent('update.progress', (e) => e.phase === 'preflight');
  await assert.rejects(second.c.request('update.apply'), (e) => e instanceof RequestError && e.code === 'conflict');
  assert.equal((await second.c.request('update.status')).applying, true);
  trial.open();
  assert.equal((await first).applying, false);
});

test('update.status reports what the supervisor wrote about the last update', async () => {
  const { c } = await boot({});
  writeUpdateState(home, {
    from: HEAD,
    to: NEW,
    lockChanged: false,
    pending: false,
    at: '2026-01-02T03:04:05.000Z',
    result: 'rolled_back',
    error: 'not ready within 30 s',
    manualRestart: true,
  });
  const status = await c.request('update.status');
  assert.deepEqual(status.last, {
    at: '2026-01-02T03:04:05.000Z',
    from: HEAD,
    to: NEW,
    result: 'rolled_back',
    error: 'not ready within 30 s',
  });
  assert.equal(status.manualRestart, true);
});
