// How ezAI updates itself from its git checkout. The only way forward is a fast-forward to origin/main, so local commits and changes are never overwritten.

import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UpdateCommit, UpdatePhase, UpdateState } from '../../../protocol/index.ts';
import { BUILD_TIMEOUT_MS, lastLine, NPM_CI_TIMEOUT_MS, type Redo, rollBack } from '../supervisor.ts';
import { PACKAGE_ROOT } from './package.ts';
import { execRun, type Run } from './run.ts';

/** What the update module works with: tests and the e2e daemon pass a scripted `run`, the CLI adds `restart`. */
export interface UpdateEnv {
  run: Run;
  /** The checkout: the folder with package.json. */
  root: string;
  /** The CLI file the daemon is started from, relative to `root`. Default: the one this process runs (`RUNNING_ENTRY`). */
  entry?: string;
  /** Present when a supervisor can restart the daemon. `supervisor`: its own code changed as well. */
  restart?: (opts: { supervisor: boolean }) => void;
  /** Ask origin now and then without being asked (the real daemon does; tests do not, or with their own first delay). */
  autoCheck?: boolean | { firstMs: number };
}

/** The CLI this code was loaded with, relative to the checkout (source or build output). The next daemon starts from the same file. */
export const RUNNING_ENTRY = relative(
  PACKAGE_ROOT,
  fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../cli.ts' : '../cli.js', import.meta.url)),
);

/** True when `entry` is build output: an update then has to compile the new sources before anything can run them. */
const isBuilt = (entry: string): boolean => entry.endsWith('.js');

export const defaultUpdateEnv = (): UpdateEnv => ({ run: execRun, root: PACKAGE_ROOT });

/** The part of `UpdateStatus` that git answers. */
export interface UpdateCheck {
  state: UpdateState;
  rev: string | null;
  behind: number;
  commits: UpdateCommit[];
}

/** Something that normally works did not (origin unreachable, the merge refused): an error for the caller, with git's own words. */
export class UpdateError extends Error {}

/** What an update changed, by the paths it touched. */
export interface Changed {
  /** Files the browser loads: a page reload is enough. */
  web: boolean;
  /** The Electron shell: the desktop app has to relaunch. */
  desktop: boolean;
  /** Code the daemon has in memory: it has to restart. */
  daemon: boolean;
  /** package-lock.json: `npm ci`, and a restart. */
  deps: boolean;
  /** Code the supervisor itself has in memory. */
  supervisor: boolean;
  /** What daemon/dist is compiled from: a daemon that runs from there needs `npm run build`. */
  build: boolean;
}

/** The files the supervisor process loads and keeps using (daemon/src/supervisor.ts and what it is started from). */
const SUPERVISOR_FILES = ['daemon/src/supervisor.ts', 'daemon/src/cli.ts', 'daemon/src/lib/run.ts'];

const BUILD_CONFIG = ['tsconfig.json', 'daemon/tsconfig.build.json'];

export function classify(paths: string[]): Changed {
  const touched = (test: (path: string) => boolean) => paths.some(test);
  return {
    // the web app's libraries come from node_modules, so a new lockfile can change them too
    web: touched((p) => p.startsWith('web/') || p === 'package-lock.json'),
    desktop: touched((p) => p.startsWith('desktop/')),
    // protocol/ holds runtime values the daemon imports; package.json holds the version it reports
    daemon: touched((p) => p.startsWith('daemon/src/') || p.startsWith('protocol/') || p === 'package.json'),
    deps: touched((p) => p === 'package-lock.json'),
    supervisor: touched((p) => SUPERVISOR_FILES.includes(p)),
    build: touched((p) => p.startsWith('daemon/src/') || p.startsWith('protocol/') || BUILD_CONFIG.includes(p)),
  };
}

/** For when git cannot say what an update touched: reinstalling and restarting too much is safe, too little is not. */
const EVERYTHING: Changed = { web: true, desktop: true, daemon: true, deps: true, supervisor: true, build: true };

/** The packages the daemon imports on first use rather than at start (the SDK, zod, Playwright). */
export const LAZY_PACKAGES: readonly string[] = ['@anthropic-ai/claude-agent-sdk', 'zod', 'playwright-core'];

/** An update replaces node_modules under the running daemon, so its old code must never import a new or half-installed package later. */
export async function preloadLazyPackages(): Promise<void> {
  await Promise.all(LAZY_PACKAGES.map((name) => import(name)));
}

/** True when the running daemon (or its supervisor) still has code from before the update in memory. */
export const needsRestart = (c: Changed): boolean => c.daemon || c.deps || c.supervisor;

const MAX_COMMITS = 50;
const lines = (text: string) => text.split('\n').filter((line) => line !== '');

/** HEAD when `root` is the top of a git checkout, else null (also when it merely sits inside someone else's repository). */
export async function headRev(run: Run, root: string): Promise<string | null> {
  const prefix = await run('git', ['rev-parse', '--show-prefix'], { cwd: root });
  if (prefix.code !== 0 || prefix.stdout.trim() !== '') return null;
  const head = await run('git', ['rev-parse', 'HEAD'], { cwd: root });
  return head.code === 0 && head.stdout.trim() ? head.stdout.trim() : null;
}

/** Throws `UpdateError` only when the fetch or the comparison fails; everything that keeps ezAI from updating is a `state`. 'dirty' wins over 'diverged': it is the one to solve first. */
export async function checkUpdate(run: Run, root: string): Promise<UpdateCheck> {
  const git = (...args: string[]) => run('git', args, { cwd: root });
  const rev = await headRev(run, root);
  if (rev === null) return { state: 'not_git', rev: null, behind: 0, commits: [] };
  if ((await git('remote', 'get-url', 'origin')).code !== 0) return { state: 'no_origin', rev, behind: 0, commits: [] };

  const fetch = await git('fetch', 'origin', 'main');
  if (fetch.code !== 0) throw new UpdateError(`git fetch origin main failed: ${lastLine(fetch.stderr)}`);

  // "<ahead>\t<behind>": commits only here, commits only on origin/main
  const count = await git('rev-list', '--left-right', '--count', 'HEAD...origin/main');
  const [ahead, behind] = count.stdout.trim().split(/\s+/).map(Number);
  if (count.code !== 0 || ahead === undefined || behind === undefined || !Number.isInteger(ahead) || !Number.isInteger(behind))
    throw new UpdateError(`could not compare with origin/main: ${lastLine(count.stderr) || count.stdout.trim()}`);

  const log = behind > 0 ? await git('log', `--max-count=${MAX_COMMITS}`, '--format=%H%x09%s', 'HEAD..origin/main') : null;
  const commits = lines(log?.stdout ?? '').map((line): UpdateCommit => {
    const tab = line.indexOf('\t');
    return tab < 0 ? { sha: line, subject: '' } : { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
  });

  // untracked files do not count: a fast-forward that would overwrite one is refused by git itself
  const status = await git('status', '--porcelain', '--untracked-files=no');
  const dirty = status.code !== 0 || status.stdout.trim() !== '';
  const state: UpdateState = dirty ? 'dirty' : ahead > 0 && behind > 0 ? 'diverged' : 'ok';
  return { state, rev, behind, commits };
}

export type ApplyOutcome =
  /** Nothing was touched: the checkout cannot update (`check.state`), or it has nothing to get (`behind` 0). */
  | { kind: 'unchanged'; check: UpdateCheck }
  /** The checkout is on `to`, dependencies are installed and a trial start worked. */
  | { kind: 'applied'; from: string; to: string; changed: Changed; redo: Redo }
  /** The new version did not install or start. The checkout is back on `from` (where `check` still holds), unless `result` is 'rollback_failed'. */
  | {
      kind: 'failed';
      check: UpdateCheck;
      from: string;
      to: string;
      redo: Redo;
      result: 'install_failed' | 'preflight_failed' | 'rollback_failed';
      error: string;
    };

/**
 * Fetch, fast-forward, `npm ci` and `npm run build` when needed, then a trial start of the new daemon (`ezai preflight`).
 * When one of those fails the checkout goes back to the old commit. Throws `UpdateError` when the fetch or the merge
 * itself fails; nothing has changed then.
 */
export async function applyUpdate(
  run: Run,
  root: string,
  onPhase: (phase: UpdatePhase, message?: string) => void,
  entry: string = RUNNING_ENTRY,
): Promise<ApplyOutcome> {
  const git = (...args: string[]) => run('git', args, { cwd: root });
  onPhase('fetch');
  const check = await checkUpdate(run, root);
  if (check.state !== 'ok' || check.rev === null || check.behind === 0) return { kind: 'unchanged', check };
  const from = check.rev;

  onPhase('merge');
  const merge = await git('merge', '--ff-only', 'origin/main');
  if (merge.code !== 0) throw new UpdateError(`git merge --ff-only origin/main failed: ${lastLine(merge.stderr)}`);
  const head = await headRev(run, root);
  const to = head ?? from;
  const diff = head === null ? null : await git('diff', '--name-only', from, to);
  // an empty list from a diff that failed would read as "nothing to install, nothing to restart"
  const changed = diff?.code === 0 ? classify(lines(diff.stdout)) : EVERYTHING;

  const redo: Redo = { install: changed.deps, build: isBuilt(entry) && changed.build };

  const undo = async (result: 'install_failed' | 'preflight_failed', error: string): Promise<ApplyOutcome> => {
    onPhase('rollback', error);
    const failed = await rollBack(run, root, from, redo);
    return failed
      ? { kind: 'failed', check, from, to, redo, result: 'rollback_failed', error: `${error}; ${failed}` }
      : { kind: 'failed', check, from, to, redo, result, error };
  };

  // one phase for the clients: both make the new code runnable
  if (redo.install || redo.build) onPhase('install');
  if (redo.install) {
    const ci = await run('npm', ['ci'], { cwd: root, timeoutMs: NPM_CI_TIMEOUT_MS });
    if (ci.code !== 0) return undo('install_failed', `npm ci failed: ${lastLine(ci.stderr)}`);
  }
  if (redo.build) {
    // explicit, also after `npm ci` (whose `prepare` builds too): the trial below must never run the old output
    const build = await run('npm', ['run', 'build'], { cwd: root, timeoutMs: BUILD_TIMEOUT_MS });
    // tsc reports on stdout
    if (build.code !== 0) return undo('install_failed', `npm run build failed: ${lastLine(build.stderr) || lastLine(build.stdout)}`);
  }

  onPhase('preflight');
  // a separate process: it loads the new code, which this one cannot
  const trial = await run(process.execPath, [entry, 'preflight'], { cwd: root });
  if (trial.code !== 0)
    return undo('preflight_failed', `the new version did not start: ${lastLine(trial.stderr) || `exit code ${trial.code}`}`);

  return { kind: 'applied', from, to, changed, redo };
}
