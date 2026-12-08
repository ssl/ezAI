// The updater and the rollback against real git and npm: a bare origin and a clone of a tiny package under a temp dir, no network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import type { UpdatePhase } from '../../protocol/index.ts';
import { silentLogger } from '../src/core/app.ts';
import { defaultConfig, saveConfig } from '../src/core/config.ts';
import { type RunningDaemon, startDaemon } from '../src/daemon.ts';
import { execRun } from '../src/lib/run.ts';
import { applyUpdate, checkUpdate } from '../src/lib/updater.ts';
import { rollBack } from '../src/supervisor.ts';
import { connect, type TestClient } from './helpers.ts';

const base = mkdtempSync(join(tmpdir(), 'ezai-update-git-'));
const empty = join(base, 'empty');
writeFileSync(empty, '');
// npm refuses one file as both its user and its global configuration
const emptyGlobal = join(base, 'empty-global');
writeFileSync(emptyGlobal, '');
mkdirSync(join(base, 'home'));
// `execRun` passes this process's environment on: no user or system configuration reaches git or npm, and npm stays off the network
Object.assign(process.env, {
  HOME: join(base, 'home'),
  GIT_CONFIG_GLOBAL: empty,
  GIT_CONFIG_SYSTEM: empty,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  npm_config_userconfig: empty,
  npm_config_globalconfig: emptyGlobal,
  npm_config_cache: join(base, 'npm-cache'),
  npm_config_offline: 'true',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_update_notifier: 'false',
});
after(() => rmSync(base, { recursive: true, force: true }));

/** The daemon as build output, like an installed ezAI: `npm run build` copies the sources to daemon/dist. */
const ENTRY = 'daemon/dist/cli.js';
const CLI_OK = "process.exit(process.argv[2] === 'preflight' ? 0 : 2);\n";
const CLI_BROKEN = "console.error('Error: boom');\nprocess.exit(1);\n";
const BUILD = "import { cpSync } from 'node:fs';\ncpSync('daemon/src', 'daemon/dist', { recursive: true });\n";
const PACKAGE = { name: 'fake-ezai', version: '1.0.0', private: true, scripts: { build: 'node build.mjs' } };
const LOCK = {
  name: 'fake-ezai',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: { '': { name: 'fake-ezai', version: '1.0.0' } },
};
/** The same package with one dependency, a folder in the checkout, so `npm ci` has something to install without a registry. */
const WITH_DEP = {
  'package.json': json({ ...PACKAGE, dependencies: { dep: 'file:dep' } }),
  'package-lock.json': json({
    ...LOCK,
    packages: {
      '': { name: 'fake-ezai', version: '1.0.0', dependencies: { dep: 'file:dep' } },
      dep: { version: '1.0.0' },
      'node_modules/dep': { resolved: 'dep', link: true },
    },
  }),
  'dep/package.json': json({ name: 'dep', version: '1.0.0' }),
};

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const head = (cwd: string): string => git(cwd, 'rev-parse', 'HEAD');
const read = (cwd: string, file: string): string => readFileSync(join(cwd, file), 'utf8');

function commit(cwd: string, subject: string, files: Record<string, string>): string {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', subject);
  return head(cwd);
}

interface Repos {
  /** The installed ezAI: a clone of origin with its build output. */
  root: string;
  /** Rev of the first commit, where `root` starts. */
  first: string;
  /** Commits on origin/main from a second clone. */
  publish(subject: string, files: Record<string, string>): string;
}

let n = 0;
function repos(): Repos {
  const dir = join(base, `case-${++n}`);
  const origin = join(dir, 'origin.git');
  const upstream = join(dir, 'upstream');
  const root = join(dir, 'checkout');
  mkdirSync(dir);
  git(dir, 'init', '-q', '--bare', '--initial-branch=main', origin);
  git(dir, 'init', '-q', '--initial-branch=main', upstream);
  git(upstream, 'remote', 'add', 'origin', origin);
  const first = commit(upstream, 'First version', {
    '.gitignore': 'node_modules\ndaemon/dist\n',
    'package.json': json(PACKAGE),
    'package-lock.json': json(LOCK),
    'build.mjs': BUILD,
    'daemon/src/cli.js': CLI_OK,
    'web/app.js': '// one\n',
  });
  git(upstream, 'push', '-q', 'origin', 'main');
  git(dir, 'clone', '-q', origin, root);
  cpSync(join(root, 'daemon/src'), join(root, 'daemon/dist'), { recursive: true });
  return {
    root,
    first,
    publish(subject, files) {
      const sha = commit(upstream, subject, files);
      git(upstream, 'push', '-q', 'origin', 'main');
      return sha;
    },
  };
}

async function apply(root: string) {
  const phases: UpdatePhase[] = [];
  const outcome = await applyUpdate(execRun, root, (phase) => phases.push(phase), ENTRY);
  return { outcome, phases };
}

test('check on real git: up to date, then the commits origin/main gained, newest first, and the checkout does not move', async () => {
  const r = repos();
  assert.deepEqual(await checkUpdate(execRun, r.root), { state: 'ok', rev: r.first, behind: 0, commits: [] });
  const second = r.publish('Add the update panel', { 'web/app.js': '// two\n' });
  const third = r.publish('Fix the sidebar\tand a tab in the subject', { 'web/app.js': '// three\n' });
  assert.deepEqual(await checkUpdate(execRun, r.root), {
    state: 'ok',
    rev: r.first,
    behind: 2,
    commits: [
      { sha: third, subject: 'Fix the sidebar\tand a tab in the subject' },
      { sha: second, subject: 'Add the update panel' },
    ],
  });
  assert.equal(head(r.root), r.first);
  assert.equal(read(r.root, 'web/app.js'), '// one\n');
});

test('check on real git: a plain folder and a folder inside a checkout are not_git, a repository without origin is no_origin', async () => {
  const r = repos();
  const plain = join(base, `plain-${n}`);
  mkdirSync(plain);
  assert.equal((await checkUpdate(execRun, plain)).state, 'not_git');
  assert.equal((await checkUpdate(execRun, join(r.root, 'web'))).state, 'not_git');
  git(r.root, 'remote', 'remove', 'origin');
  assert.deepEqual(await checkUpdate(execRun, r.root), { state: 'no_origin', rev: r.first, behind: 0, commits: [] });
});

test('apply on real git: a web-only update fast-forwards and runs neither npm ci nor a build', async () => {
  const r = repos();
  const second = r.publish('Change the web app', { 'web/app.js': '// two\n' });
  const { outcome, phases } = await apply(r.root);
  assert.equal(outcome.kind, 'applied');
  assert.deepEqual(outcome, {
    kind: 'applied',
    from: r.first,
    to: second,
    changed: { web: true, desktop: false, daemon: false, deps: false, supervisor: false, build: false },
    redo: { install: false, build: false },
  });
  assert.deepEqual(phases, ['fetch', 'merge', 'preflight']);
  assert.equal(head(r.root), second);
  assert.equal(read(r.root, 'web/app.js'), '// two\n');
  assert.ok(!existsSync(join(r.root, 'node_modules')));
  assert.deepEqual(await checkUpdate(execRun, r.root), { state: 'ok', rev: second, behind: 0, commits: [] });
});

test('apply on real git: a changed lockfile and changed sources are installed and built before the trial start', async () => {
  const r = repos();
  const second = r.publish('Add a dependency', { ...WITH_DEP, 'daemon/src/cli.js': `// two\n${CLI_OK}` });
  const { outcome, phases } = await apply(r.root);
  assert.equal(outcome.kind, 'applied');
  assert.deepEqual(phases, ['fetch', 'merge', 'install', 'preflight']);
  assert.equal(head(r.root), second);
  assert.equal(read(r.root, 'node_modules/dep/package.json'), WITH_DEP['dep/package.json']);
  assert.equal(read(r.root, ENTRY), `// two\n${CLI_OK}`);
});

test('apply on real git: a changed tracked file refuses the update and is left alone; an untracked file does not count', async () => {
  const r = repos();
  r.publish('Change the web app', { 'web/app.js': '// two\n' });
  writeFileSync(join(r.root, 'notes.txt'), 'mine\n');
  assert.equal((await checkUpdate(execRun, r.root)).state, 'ok');

  writeFileSync(join(r.root, 'web/app.js'), '// my edit\n');
  const { outcome, phases } = await apply(r.root);
  assert.equal(outcome.kind, 'unchanged');
  assert.equal(outcome.kind === 'unchanged' && outcome.check.state, 'dirty');
  assert.equal(outcome.kind === 'unchanged' && outcome.check.behind, 1);
  assert.deepEqual(phases, ['fetch']);
  assert.equal(head(r.root), r.first);
  assert.equal(read(r.root, 'web/app.js'), '// my edit\n');
  assert.equal(read(r.root, 'notes.txt'), 'mine\n');
});

test('apply on real git: a local commit next to new commits on origin is diverged and nothing is merged', async () => {
  const r = repos();
  r.publish('Change the web app', { 'web/app.js': '// two\n' });
  const mine = commit(r.root, 'My own change', { 'mine.txt': 'mine\n' });
  const { outcome } = await apply(r.root);
  assert.equal(outcome.kind === 'unchanged' && outcome.check.state, 'diverged');
  assert.equal(head(r.root), mine);
});

test('apply on real git: a new version that does not start is rolled back, with the old dependencies and the old build', async () => {
  const r = repos();
  const second = r.publish('Break the daemon', { ...WITH_DEP, 'daemon/src/cli.js': CLI_BROKEN, 'web/app.js': '// two\n' });
  const { outcome, phases } = await apply(r.root);
  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.kind === 'failed' && outcome.result, 'preflight_failed');
  assert.equal(outcome.kind === 'failed' && outcome.error, 'the new version did not start: Error: boom');
  assert.equal(outcome.kind === 'failed' && outcome.to, second);
  assert.deepEqual(phases, ['fetch', 'merge', 'install', 'preflight', 'rollback']);
  assert.equal(head(r.root), r.first);
  assert.equal(read(r.root, 'web/app.js'), '// one\n');
  assert.equal(read(r.root, ENTRY), CLI_OK);
  assert.ok(!existsSync(join(r.root, 'node_modules/dep')));
  assert.ok(!existsSync(join(r.root, 'dep')));
  assert.equal(git(r.root, 'status', '--porcelain'), '');
  // the update is still on offer
  assert.equal((await checkUpdate(execRun, r.root)).behind, 1);
});

test('rollback on real git: returns to the old rev, and refuses when a file the update changed was edited since', async () => {
  const r = repos();
  const second = r.publish('Change the web app', { 'web/app.js': '// two\n' });
  assert.equal((await apply(r.root)).outcome.kind, 'applied');
  assert.equal(head(r.root), second);

  writeFileSync(join(r.root, 'web/app.js'), '// my edit\n');
  const refused = await rollBack(execRun, r.root, r.first, { install: false, build: false });
  assert.match(refused ?? '', new RegExp(`^git reset --keep ${r.first.slice(0, 12)} failed: .+`));
  assert.equal(head(r.root), second);
  assert.equal(read(r.root, 'web/app.js'), '// my edit\n');

  // an edit to a file the update did not touch travels along
  git(r.root, 'checkout', '--', 'web/app.js');
  writeFileSync(join(r.root, 'build.mjs'), `${BUILD}// mine\n`);
  assert.equal(await rollBack(execRun, r.root, r.first, { install: false, build: true }), null);
  assert.equal(head(r.root), r.first);
  assert.equal(read(r.root, 'web/app.js'), '// one\n');
  assert.equal(read(r.root, 'build.mjs'), `${BUILD}// mine\n`);
});

let daemon: RunningDaemon | undefined;
let client: TestClient | undefined;
afterEach(async () => {
  client?.close();
  await daemon?.stop();
  daemon = undefined;
});

test('update.check and update.apply over the socket move a real checkout and tell the clients', async () => {
  const r = repos();
  process.env.EZAI_HOME = join(base, `ezai-home-${n}`);
  process.env.EZAI_SECRETS = 'file';
  const config = defaultConfig(0);
  saveConfig(config);
  daemon = await startDaemon({ config, port: 0, logger: silentLogger, update: { run: execRun, root: r.root, entry: ENTRY } });
  client = await connect({ wsUrl: `ws://127.0.0.1:${daemon.http.port}/ws`, token: daemon.token });
  assert.equal((await client.request('update.status')).rev, r.first);

  const second = r.publish('Change the web app', { 'web/app.js': '// two\n' });
  const checked = await client.request('update.check');
  assert.equal(checked.state, 'ok');
  assert.equal(checked.behind, 1);
  assert.deepEqual(checked.commits, [{ sha: second, subject: 'Change the web app' }]);

  const applied = await client.request('update.apply');
  assert.equal(applied.rev, second);
  assert.equal(applied.behind, 0);
  assert.equal(applied.last?.result, 'updated');
  assert.deepEqual(await client.waitEvent('update.applied'), {
    ev: 'update.applied',
    rev: second,
    web: true,
    desktop: false,
    daemon: false,
  });
  assert.equal(head(r.root), second);
});
