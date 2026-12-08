import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { UpdatePhase } from '../../protocol/index.ts';
import { TIMED_OUT } from '../src/lib/run.ts';
import {
  applyUpdate,
  type Changed,
  checkUpdate,
  classify,
  headRev,
  LAZY_PACKAGES,
  needsRestart,
  preloadLazyPackages,
  RUNNING_ENTRY,
  UpdateError,
} from '../src/lib/updater.ts';
import { BUILD_TIMEOUT_MS, NPM_CI_TIMEOUT_MS } from '../src/supervisor.ts';
import { fakeGit } from './fakes/fake-git.ts';

const ROOT = '/checkout';
const HEAD = 'a'.repeat(40);
const NEW = 'c'.repeat(40);
const INCOMING = [
  { sha: NEW, subject: 'Fix the sidebar\tand a tab in the subject' },
  { sha: 'b'.repeat(40), subject: 'Add the update panel' },
];

const DIST = 'daemon/dist/daemon/src/cli.js';
const NO_REDO = { install: false, build: false };

/** Runs an apply and collects its phases. With `entry`: for a daemon that was started from that file. */
async function apply(git: ReturnType<typeof fakeGit>, entry?: string) {
  const phases: UpdatePhase[] = [];
  const outcome = await applyUpdate(git.run, ROOT, (phase) => phases.push(phase), entry);
  return { outcome, phases };
}
/** The commands that change something: everything else only reads. */
const writes = (calls: string[]) => calls.filter((c) => /^(git (merge|reset)|npm|node) /.test(c));

test('check: not a git checkout, also when the folder only sits inside another repository', async () => {
  assert.deepEqual(await checkUpdate(fakeGit({ notGit: true }).run, ROOT), { state: 'not_git', rev: null, behind: 0, commits: [] });
  const nested = fakeGit();
  const run: typeof nested.run = async (cmd, args, opts) =>
    args.join(' ') === 'rev-parse --show-prefix' ? { code: 0, stdout: 'node_modules/ezai/\n', stderr: '' } : nested.run(cmd, args, opts);
  assert.equal(await headRev(run, ROOT), null);
  assert.equal((await checkUpdate(run, ROOT)).state, 'not_git');
});

test('check: no origin is a state, and nothing is fetched', async () => {
  const git = fakeGit({ noOrigin: true });
  assert.deepEqual(await checkUpdate(git.run, ROOT), { state: 'no_origin', rev: HEAD, behind: 0, commits: [] });
  assert.ok(!git.calls.some((c) => c.startsWith('git fetch')));
});

test('check: counts the new commits on origin/main and lists them, newest first', async () => {
  const git = fakeGit({ incoming: INCOMING });
  assert.deepEqual(await checkUpdate(git.run, ROOT), { state: 'ok', rev: HEAD, behind: 2, commits: INCOMING });
  // origin/main after a fetch of main is the only source of "latest"
  assert.ok(git.calls.indexOf('git fetch origin main') < git.calls.indexOf('git rev-list --left-right --count HEAD...origin/main'));
});

test('check: a checkout level with origin is up to date', async () => {
  assert.deepEqual(await checkUpdate(fakeGit().run, ROOT), { state: 'ok', rev: HEAD, behind: 0, commits: [] });
});

test('check: local changes and local commits are states that still show what is new', async () => {
  const dirty = await checkUpdate(fakeGit({ incoming: INCOMING, dirty: true }).run, ROOT);
  assert.deepEqual([dirty.state, dirty.behind], ['dirty', 2]);
  const diverged = await checkUpdate(fakeGit({ incoming: INCOMING, ahead: 1 }).run, ROOT);
  assert.deepEqual([diverged.state, diverged.behind], ['diverged', 2]);
  // local commits with nothing new upstream: nothing to do, nothing wrong
  assert.equal((await checkUpdate(fakeGit({ ahead: 3 }).run, ROOT)).state, 'ok');
  assert.equal((await checkUpdate(fakeGit({ incoming: INCOMING, ahead: 1, dirty: true }).run, ROOT)).state, 'dirty');
});

test('check: a fetch that fails is an error with what git said', async () => {
  const git = fakeGit({ fail: { 'git fetch': 'warning: x\nfatal: unable to access origin' } });
  await assert.rejects(
    checkUpdate(git.run, ROOT),
    (e) => e instanceof UpdateError && /fetch origin main failed: fatal: unable to access origin/.test(e.message),
  );
});

for (const script of [{ notGit: true }, { noOrigin: true }, { dirty: true }, { ahead: 1 }, { incoming: [] }])
  test(`apply: changes nothing when the checkout is ${JSON.stringify(script)}`, async () => {
    const git = fakeGit({ incoming: INCOMING, ...script });
    const { outcome, phases } = await apply(git);
    assert.equal(outcome.kind, 'unchanged');
    assert.deepEqual(phases, ['fetch']);
    assert.deepEqual(writes(git.calls), []);
  });

test('apply: fast-forwards, and runs npm ci only when package-lock.json changed', async () => {
  const plain = fakeGit({ incoming: INCOMING, changed: ['web/app.js', 'package.json'] });
  const a = await apply(plain);
  assert.deepEqual(a.outcome, {
    kind: 'applied',
    from: HEAD,
    to: NEW,
    changed: classify(['web/app.js', 'package.json']),
    redo: NO_REDO,
  });
  assert.deepEqual(a.phases, ['fetch', 'merge', 'preflight']);
  assert.deepEqual(writes(plain.calls), ['git merge --ff-only origin/main', 'node daemon/src/cli.ts preflight']);
  assert.ok(plain.calls.includes(`git diff --name-only ${HEAD} ${NEW}`));

  const lock = fakeGit({ incoming: INCOMING, changed: ['package-lock.json'] });
  const b = await apply(lock);
  assert.equal(b.outcome.kind, 'applied');
  assert.deepEqual(b.phases, ['fetch', 'merge', 'install', 'preflight']);
  assert.deepEqual(writes(lock.calls), ['git merge --ff-only origin/main', 'npm ci', 'node daemon/src/cli.ts preflight']);
});

test('apply: when git cannot say what changed, everything counts as changed', async () => {
  const git = fakeGit({ incoming: INCOMING, changed: ['README.md'], fail: { 'git diff': 'fatal: bad object' } });
  const { outcome, phases } = await apply(git);
  // not "applied, nothing to install or restart": the checkout holds new code
  const everything: Changed = { web: true, desktop: true, daemon: true, deps: true, supervisor: true, build: true };
  // these tests run the sources, so there is nothing to build
  assert.deepEqual(outcome, { kind: 'applied', from: HEAD, to: NEW, changed: everything, redo: { install: true, build: false } });
  assert.deepEqual(phases, ['fetch', 'merge', 'install', 'preflight']);
  assert.ok(needsRestart(everything));
});

test('apply: a command that timed out fails like any other, and npm ci gets its own, longer deadline', async () => {
  const stalled = fakeGit({ incoming: INCOMING });
  const hung: typeof stalled.run = async (cmd, args, opts) =>
    args[0] === 'fetch' ? { code: TIMED_OUT, stdout: '', stderr: '\ntimed out after 120 s' } : stalled.run(cmd, args, opts);
  await assert.rejects(
    checkUpdate(hung, ROOT),
    (e) => e instanceof UpdateError && /fetch origin main failed: timed out after 120 s/.test(e.message),
  );

  const git = fakeGit({ incoming: INCOMING, changed: ['package-lock.json'] });
  const timeouts = new Map<string, number | undefined>();
  const run: typeof git.run = (cmd, args, opts) => {
    timeouts.set(args[0] ?? '', opts?.timeoutMs);
    return git.run(cmd, args, opts);
  };
  await applyUpdate(run, ROOT, () => {});
  assert.equal(timeouts.get('ci'), NPM_CI_TIMEOUT_MS);
  assert.equal(timeouts.get('fetch'), undefined); // the default of `execRun`
});

test('apply: never runs a command that discards local work', async () => {
  const failures: Record<string, string>[] = [{}, { 'node daemon': 'boom' }, { 'npm ci': 'boom' }];
  for (const fail of failures) {
    const git = fakeGit({ incoming: INCOMING, changed: ['package-lock.json'], fail });
    await apply(git);
    for (const call of git.calls) assert.doesNotMatch(call, /--hard|--force|checkout|clean|stash|pull|rebase|\s-f\b/);
  }
});

test('apply: a failed preflight goes back to the previous commit', async () => {
  const git = fakeGit({
    incoming: INCOMING,
    changed: ['daemon/src/daemon.ts'],
    fail: { 'node daemon/src/cli.ts preflight': 'trace\nError: boom' },
  });
  const { outcome, phases } = await apply(git);
  assert.deepEqual(outcome, {
    kind: 'failed',
    check: { state: 'ok', rev: HEAD, behind: 2, commits: INCOMING },
    from: HEAD,
    to: NEW,
    redo: NO_REDO,
    result: 'preflight_failed',
    error: 'the new version did not start: Error: boom',
  });
  assert.deepEqual(phases, ['fetch', 'merge', 'preflight', 'rollback']);
  assert.deepEqual(writes(git.calls), ['git merge --ff-only origin/main', 'node daemon/src/cli.ts preflight', `git reset --keep ${HEAD}`]);
  assert.equal(git.head(), HEAD);
});

test('apply: a failed preflight after a lock change also reinstalls the old dependencies', async () => {
  const git = fakeGit({ incoming: INCOMING, changed: ['package-lock.json'], fail: { 'node daemon': 'boom' } });
  const { outcome } = await apply(git);
  assert.equal(outcome.kind === 'failed' && outcome.result, 'preflight_failed');
  assert.deepEqual(writes(git.calls).slice(-2), [`git reset --keep ${HEAD}`, 'npm ci']);
});

test('apply: a failed npm ci goes back without trying the new version', async () => {
  const git = fakeGit({ incoming: INCOMING, changed: ['package-lock.json'], fail: { 'npm ci': 'npm ERR! network' } });
  const { outcome, phases } = await apply(git);
  // the fake fails every npm ci, so the reinstall for the old version fails too: that is reported, not hidden
  assert.equal(outcome.kind === 'failed' && outcome.result, 'rollback_failed');
  assert.match(outcome.kind === 'failed' ? outcome.error : '', /^npm ci failed: npm ERR! network; npm ci for the previous version failed/);
  assert.deepEqual(phases, ['fetch', 'merge', 'install', 'rollback']);
  assert.ok(!git.calls.some((c) => c.startsWith('node ')));
  assert.equal(git.head(), HEAD);
});

test('apply: a rollback that git refuses is reported as such', async () => {
  const git = fakeGit({
    incoming: INCOMING,
    changed: ['web/app.js'],
    fail: { 'node daemon': 'boom', 'git reset': 'error: Entry web/app.js not uptodate. Cannot merge.' },
  });
  const { outcome } = await apply(git);
  assert.equal(outcome.kind === 'failed' && outcome.result, 'rollback_failed');
  assert.match(
    outcome.kind === 'failed' ? outcome.error : '',
    /did not start: boom; git reset --keep a{12} failed: error: Entry web\/app.js not uptodate/,
  );
});

test('check: an answer of git that is not two counts is an error, not "up to date"', async () => {
  for (const count of ['', 'fatal: bad revision\n', '1\n', '1\tx\n']) {
    const git = fakeGit({ incoming: INCOMING, count });
    await assert.rejects(
      checkUpdate(git.run, ROOT),
      (e) => e instanceof UpdateError && /could not compare with origin\/main/.test(e.message),
    );
    await assert.rejects(apply(git), UpdateError);
    assert.deepEqual(writes(git.calls), []);
  }
  const refused = fakeGit({ fail: { 'git rev-list': 'fatal: ambiguous argument' } });
  await assert.rejects(
    checkUpdate(refused.run, ROOT),
    (e) => e instanceof UpdateError && e.message === 'could not compare with origin/main: fatal: ambiguous argument',
  );
});

test('the entry of a daemon that runs the sources is the source CLI', () => {
  assert.equal(RUNNING_ENTRY, join('daemon', 'src', 'cli.ts'));
});

test('apply from the build output: compiles when the sources changed, and tries the compiled CLI', async () => {
  const sources = fakeGit({ incoming: INCOMING, changed: ['protocol/index.ts'] });
  const a = await apply(sources, DIST);
  assert.equal(a.outcome.kind === 'applied' && a.outcome.redo.build, true);
  // no phase of its own on the wire: the build is part of making the new code runnable
  assert.deepEqual(a.phases, ['fetch', 'merge', 'install', 'preflight']);
  assert.deepEqual(writes(sources.calls), ['git merge --ff-only origin/main', 'npm run build', `node ${DIST} preflight`]);

  // after npm ci as well: the trial must not depend on what an install script did
  const both = fakeGit({ incoming: INCOMING, changed: ['daemon/src/daemon.ts', 'package-lock.json'] });
  await apply(both, DIST);
  assert.deepEqual(writes(both.calls), ['git merge --ff-only origin/main', 'npm ci', 'npm run build', `node ${DIST} preflight`]);

  for (const changed of [['web/app.js'], ['package.json'], ['daemon/test/core.test.ts']]) {
    const other = fakeGit({ incoming: INCOMING, changed });
    const b = await apply(other, DIST);
    assert.deepEqual(b.phases, ['fetch', 'merge', 'preflight'], changed.join());
    assert.deepEqual(writes(other.calls), ['git merge --ff-only origin/main', `node ${DIST} preflight`]);
  }

  // the sources need no build: Node runs them as they are
  const src = fakeGit({ incoming: INCOMING, changed: ['protocol/index.ts'] });
  await apply(src, 'daemon/src/cli.ts');
  assert.deepEqual(writes(src.calls), ['git merge --ff-only origin/main', 'node daemon/src/cli.ts preflight']);
});

test('apply from the build output: a failed build or trial goes back and compiles the previous version again', async () => {
  const trial = fakeGit({ incoming: INCOMING, changed: ['daemon/src/daemon.ts'], fail: { 'node daemon': 'Error: boom' } });
  const a = await apply(trial, DIST);
  assert.deepEqual(a.outcome.kind === 'failed' && [a.outcome.result, a.outcome.redo], [
    'preflight_failed',
    { install: false, build: true },
  ]);
  assert.deepEqual(writes(trial.calls), [
    'git merge --ff-only origin/main',
    'npm run build',
    `node ${DIST} preflight`,
    `git reset --keep ${HEAD}`,
    'npm run build',
  ]);

  // the build fails the first time only: the one for the previous version works
  const broken = fakeGit({ incoming: INCOMING, changed: ['daemon/src/daemon.ts'] });
  let builds = 0;
  const timeouts: Array<number | undefined> = [];
  const run: typeof broken.run = async (cmd, args, opts) => {
    if (args.join(' ') !== 'run build') return broken.run(cmd, args, opts);
    timeouts.push(opts?.timeoutMs);
    await broken.run(cmd, args, opts);
    return ++builds === 1
      ? { code: 2, stdout: 'x\ndaemon/src/daemon.ts(1,1): error TS1005\n', stderr: '' }
      : { code: 0, stdout: '', stderr: '' };
  };
  const phases: UpdatePhase[] = [];
  const b = await applyUpdate(run, ROOT, (phase) => phases.push(phase), DIST);
  assert.deepEqual(b.kind === 'failed' && [b.result, b.error], [
    'install_failed',
    'npm run build failed: daemon/src/daemon.ts(1,1): error TS1005',
  ]);
  assert.deepEqual(phases, ['fetch', 'merge', 'install', 'rollback']);
  assert.deepEqual(writes(broken.calls), ['git merge --ff-only origin/main', 'npm run build', `git reset --keep ${HEAD}`, 'npm run build']);
  assert.deepEqual(timeouts, [BUILD_TIMEOUT_MS, BUILD_TIMEOUT_MS]);

  const stuck = fakeGit({ incoming: INCOMING, changed: ['daemon/src/daemon.ts'], fail: { 'npm run build': 'tsc: not found' } });
  const c = await apply(stuck, DIST);
  assert.deepEqual(c.outcome.kind === 'failed' && [c.outcome.result, c.outcome.error], [
    'rollback_failed',
    'npm run build failed: tsc: not found; npm run build for the previous version failed: tsc: not found',
  ]);
});

test('apply: a merge that git refuses is an error and nothing else runs', async () => {
  const git = fakeGit({ incoming: INCOMING, fail: { 'git merge': 'fatal: Not possible to fast-forward, aborting.' } });
  await assert.rejects(apply(git), (e) => e instanceof UpdateError && /Not possible to fast-forward/.test(e.message));
  assert.deepEqual(writes(git.calls), ['git merge --ff-only origin/main']);
});

test('classify: what a set of changed paths means', () => {
  const none: Changed = { web: false, desktop: false, daemon: false, deps: false, supervisor: false, build: false };
  const table: Array<[string[], Partial<Changed>, boolean]> = [
    [[], {}, false],
    [['README.md', 'docs/protocol.md', 'daemon/test/core.test.ts', 'e2e/smoke.spec.ts', 'scripts/icons.mjs'], {}, false],
    [['web/app.js', 'web/styles/sidebar.css'], { web: true }, false],
    [['desktop/main.cjs'], { desktop: true }, false],
    [['web/i18n/nl.json', 'desktop/preload.cjs'], { web: true, desktop: true }, false],
    [['daemon/src/modules/update.ts'], { daemon: true, build: true }, true],
    [['protocol/index.ts'], { daemon: true, build: true }, true],
    [['package.json'], { daemon: true }, true],
    [['package-lock.json'], { deps: true, web: true }, true],
    [['daemon/src/supervisor.ts'], { daemon: true, supervisor: true, build: true }, true],
    [['daemon/src/cli.ts'], { daemon: true, supervisor: true, build: true }, true],
    [['daemon/src/lib/run.ts'], { daemon: true, supervisor: true, build: true }, true],
    [['web/app.js', 'daemon/src/daemon.ts', 'package-lock.json'], { web: true, daemon: true, deps: true, build: true }, true],
    // the compiler's settings change the output but not the code that runs now
    [['daemon/tsconfig.build.json'], { build: true }, false],
    [['tsconfig.json', 'web/tsconfig.json'], { build: true, web: true }, false],
    // only the folder itself counts, not a name that starts the same
    [['website/index.html', 'desktop-notes.txt', 'daemon/src-old/x.ts'], {}, false],
  ];
  for (const [paths, expected, restart] of table) {
    assert.deepEqual(classify(paths), { ...none, ...expected }, paths.join(', '));
    assert.equal(needsRestart(classify(paths)), restart, paths.join(', '));
  }
});

test('everything the daemon imports on first use is preloaded before an update can change it', async () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  // these load code in a process of their own (a CLI command, a session host), or at the daemon's start (cli.ts)
  const ownProcess = ['cli.ts', 'commands.ts', 'host/run-host.ts'];
  const lazy = new Set<string>();
  for (const entry of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!entry.endsWith('.ts')) continue;
    const file = relative(src, join(src, entry));
    for (const [, name = ''] of readFileSync(join(src, entry), 'utf8').matchAll(/\bimport\('([^']+)'\)/g)) {
      if (name.startsWith('node:')) continue;
      if (!name.startsWith('.')) lazy.add(name);
      else
        assert.ok(
          ownProcess.includes(file),
          `${file} imports ${name} on first use: after an update that would load new code into the old daemon`,
        );
    }
  }
  assert.deepEqual([...lazy].sort(), [...LAZY_PACKAGES].sort());
  await preloadLazyPackages();
});
