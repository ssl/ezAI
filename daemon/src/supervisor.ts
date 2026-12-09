// The process behind `ezai start`. Node builtins only, so an update rarely changes code this process already has in memory.
import { type ChildProcess, spawn } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateResult } from '../../protocol/index.ts';
import type { Run } from './lib/run.ts';

/** `update-state.json` in the ezAI home: the daemon writes it with `pending: true` before it asks for a restart, and the supervisor settles it with a `result`. */
export interface UpdateStateFile {
  from: string;
  to: string;
  /** package-lock.json changed, so going back to `from` needs `npm ci` again. */
  lockChanged: boolean;
  /** The daemon runs from the build output and its sources changed, so going back to `from` needs `npm run build` again. */
  rebuild?: boolean;
  /** The next daemon start is the first one on `to`: check it, and go back to `from` when it fails. */
  pending: boolean;
  at: string;
  result?: UpdateResult;
  error?: string;
  /** The update changed the supervisor's own code and nothing restarts the supervisor by itself. */
  manualRestart?: boolean;
}

export type ChildMessage =
  /** It listens; `healthUrl` is its /healthz. */
  | { t: 'ready'; rev: string | null; healthUrl: string }
  /** It stops now and wants to be started again; `supervisor` when the supervisor's own code changed too. */
  | { t: 'restart'; supervisor?: boolean };

/** The supervisor's exit code when it wants to be started again: the service manager restarts it on a failure only, so a clean exit 0 stays down. */
export const RELAUNCH_EXIT = 75;

const statePath = (home: string) => join(home, 'update-state.json');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const RESULTS: readonly string[] = ['updated', 'rolled_back', 'preflight_failed', 'install_failed', 'rollback_failed'];
const isResult = (v: unknown): v is UpdateResult => typeof v === 'string' && RESULTS.includes(v);

/** The state file, or null when there is none or it is not one (a broken file must not keep the daemon from starting). */
export function readUpdateState(home: string): UpdateStateFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(statePath(home), 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(raw) || typeof raw.from !== 'string' || typeof raw.to !== 'string') return null;
  return {
    from: raw.from,
    to: raw.to,
    lockChanged: raw.lockChanged === true,
    ...(raw.rebuild === true ? { rebuild: true } : {}),
    pending: raw.pending === true,
    at: typeof raw.at === 'string' ? raw.at : new Date(0).toISOString(),
    ...(isResult(raw.result) ? { result: raw.result } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    ...(raw.manualRestart === true ? { manualRestart: true } : {}),
  };
}

export function writeUpdateState(home: string, state: UpdateStateFile): void {
  // written next to the file and renamed: a crash half-way must not leave a file that reads as "nothing pending"
  const tmp = `${statePath(home)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, statePath(home));
}

/** The last line of a command's output: where git, npm and Node say what went wrong. */
export const lastLine = (text: string) => text.trim().split('\n').pop() ?? '';

/** How long `npm ci` gets: a cold install is slow, one that stalls must still end. */
export const NPM_CI_TIMEOUT_MS = 15 * 60_000;
export const BUILD_TIMEOUT_MS = 5 * 60_000;

/** What bringing the files of a commit into use takes besides git. */
export interface Redo {
  /** `npm ci`: package-lock.json differs. */
  install: boolean;
  /** `npm run build`: the daemon runs from daemon/dist and its sources differ. */
  build: boolean;
}

/** Returns null, or why it could not. `git reset --keep` rather than `--hard`: it refuses when a file the update changed was edited since, so local work is never overwritten. */
export async function rollBack(run: Run, root: string, from: string, redo: Redo): Promise<string | null> {
  // a file rewritten with the same content looks modified to --keep until the index is refreshed
  await run('git', ['update-index', '-q', '--refresh'], { cwd: root });
  const reset = await run('git', ['reset', '--keep', from], { cwd: root });
  if (reset.code !== 0) return `git reset --keep ${from.slice(0, 12)} failed: ${lastLine(reset.stderr)}`;
  if (redo.install) {
    const ci = await run('npm', ['ci'], { cwd: root, timeoutMs: NPM_CI_TIMEOUT_MS });
    if (ci.code !== 0) return `npm ci for the previous version failed: ${lastLine(ci.stderr)}`;
  }
  if (redo.build) {
    const build = await run('npm', ['run', 'build'], { cwd: root, timeoutMs: BUILD_TIMEOUT_MS });
    // tsc reports on stdout
    if (build.code !== 0) return `npm run build for the previous version failed: ${lastLine(build.stderr) || lastLine(build.stdout)}`;
  }
  return null;
}

/** A copy of the database from before the first start of new code, for recovery by hand only (migrations are additive, so the old code runs on the new schema). */
function backupDb(home: string): void {
  const db = join(home, 'ezai.db');
  const copy = join(home, 'ezai.db.pre-update');
  if (!existsSync(db)) return;
  copyFileSync(db, copy);
  // sqlite pairs a database with "<name>-wal": after a crash the last writes are still in there
  if (existsSync(`${db}-wal`)) copyFileSync(`${db}-wal`, `${copy}-wal`);
  else rmSync(`${copy}-wal`, { force: true });
}

export interface SuperviseOptions {
  /** The ezAI home (state file, database) and the checkout to roll back. */
  home: string;
  root: string;
  /** How to start the daemon. It gets an IPC channel and speaks `ChildMessage`. */
  child: { cmd: string; args: string[]; env?: NodeJS.ProcessEnv };
  /** Runs git and npm for a rollback. */
  run: Run;
  log(line: string): void;
  /** True when something (launchd, or systemd with EZAI_SERVICE=systemd) starts a new supervisor after this one exits: the way to get new supervisor code running. */
  relaunchable: boolean;
  /** Called each time a daemon reports ready. */
  onReady?: () => void;
  /** How long a daemon on new code gets to report ready. */
  readyTimeoutMs?: number;
  /** The wait before starting again after the n-th unexpected exit in a row (n from 1). */
  backoffMs?: (failures: number) => number;
  /** A daemon that ran this long counts as healthy again: the next crash starts the backoff from the beginning. */
  stableMs?: number;
  /** How long a daemon gets to stop, after a signal or after it asked for a restart, before it is killed. */
  killGraceMs?: number;
}

export interface Supervisor {
  /** Resolves with the exit code for the supervisor process when it is done: after `stop`, after a daemon that never started, or to be relaunched. */
  done: Promise<number>;
  /** Passes the signal on to the daemon and ends the supervisor: SIGINT stops the daemon for good, SIGTERM leaves its sessions running for the next start. */
  stop(signal?: 'SIGINT' | 'SIGTERM'): void;
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const isChildMessage = (m: unknown): m is ChildMessage =>
  isRecord(m) &&
  ((m.t === 'ready' && typeof m.healthUrl === 'string' && (m.rev === null || typeof m.rev === 'string')) || m.t === 'restart');

async function healthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body: unknown = await res.json();
    return res.ok && isRecord(body) && body.ok === true;
  } catch {
    return false;
  }
}

export function supervise(opts: SuperviseOptions): Supervisor {
  const { home, root, log } = opts;
  const readyTimeoutMs = opts.readyTimeoutMs ?? 30_000;
  const backoffMs = opts.backoffMs ?? ((n: number) => Math.min(30_000, 1000 * 2 ** (n - 1)));
  const stableMs = opts.stableMs ?? 60_000;
  const killGraceMs = opts.killGraceMs ?? 10_000;

  let stopping = false;
  let current: { proc: ChildProcess; exited: Promise<Exit> } | null = null;
  /** Ends a wait early when `stop` is called. */
  let wake = () => {};
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  /** A stop that hangs must not hang the supervisor. */
  function killAfterGrace(child: { proc: ChildProcess; exited: Promise<Exit> }): void {
    const kill = setTimeout(() => child.proc.kill('SIGKILL'), killGraceMs);
    void child.exited.then(() => clearTimeout(kill));
  }

  /** Asks the daemon to stop and waits until it is gone, so its port is free again. */
  async function end(child: { proc: ChildProcess; exited: Promise<Exit> }, signal: 'SIGINT' | 'SIGTERM' = 'SIGTERM'): Promise<void> {
    child.proc.kill(signal);
    killAfterGrace(child);
    await child.exited;
  }

  function start() {
    const proc = spawn(opts.child.cmd, opts.child.args, {
      env: opts.child.env ?? process.env,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    let restart: { supervisor: boolean } | null = null;
    let onReady: (m: Extract<ChildMessage, { t: 'ready' }>) => void = () => {};
    const ready = new Promise<Extract<ChildMessage, { t: 'ready' }>>((resolve) => {
      onReady = resolve;
    });
    const exited = new Promise<Exit>((resolve) => {
      // 'error' with a pid means a signal could not be delivered: the daemon still runs, and an unhandled 'error' would take the supervisor down
      proc.on('error', (e) => {
        if (proc.pid !== undefined) return log(`the daemon process reported: ${e.message}`);
        log(`could not start the daemon: ${e.message}`);
        resolve({ code: 127, signal: null });
      });
      proc.once('exit', (code, signal) => resolve({ code, signal }));
    });
    proc.on('message', (m) => {
      if (!isChildMessage(m)) return;
      if (m.t === 'ready') {
        onReady(m);
        try {
          opts.onReady?.();
        } catch (e) {
          log(`after the daemon was ready: ${e instanceof Error ? e.message : String(e)}`);
        }
      } else if (!restart) {
        restart = { supervisor: m.supervisor === true };
        // it stops by itself now; the loop waits for that exit
        killAfterGrace({ proc, exited });
      }
    });
    return { proc, ready, exited, restartAsked: () => restart };
  }

  /** Whether the first daemon on new code works; when not, why. */
  async function checkNew(child: ReturnType<typeof start>): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), readyTimeoutMs);
    });
    const first = await Promise.race([child.ready, child.exited.then(() => 'exited' as const), timeout]);
    clearTimeout(timer);
    if (first === 'exited') return 'the new version stopped while starting';
    if (first === 'timeout') return `the new version was not ready within ${Math.round(readyTimeoutMs / 1000)} s`;
    return (await healthy(first.healthUrl)) ? null : 'the new version started but its health check failed';
  }

  async function loop(): Promise<number> {
    const atBoot = readUpdateState(home);
    // this supervisor is the restart that was asked for
    if (atBoot?.manualRestart) writeUpdateState(home, { ...atBoot, manualRestart: undefined });
    let failures = 0;
    let everReady = false;
    /** An update changed this file or the CLI, and nothing relaunches this process. */
    let stale = false;

    while (!stopping) {
      const state = readUpdateState(home);
      const update = state?.pending ? state : null;
      if (update) {
        try {
          backupDb(home);
        } catch (e) {
          log(`could not copy the database before the update: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const startedAt = Date.now();
      const child = start();
      current = child;
      void child.ready.then(() => {
        everReady = true;
      });

      if (update) {
        const problem = await checkNew(child);
        if (stopping) break;
        if (problem) {
          log(`update to ${update.to.slice(0, 12)} failed (${problem}), going back to ${update.from.slice(0, 12)}`);
          await end(child);
          const failed = await rollBack(opts.run, root, update.from, { install: update.lockChanged, build: update.rebuild === true });
          if (failed) log(`rollback failed: ${failed}`);
          writeUpdateState(home, {
            ...update,
            pending: false,
            at: new Date().toISOString(),
            result: failed ? 'rollback_failed' : 'rolled_back',
            error: failed ? `${problem}; ${failed}` : problem,
          });
          continue;
        }
        log(`update to ${update.to.slice(0, 12)} is running`);
        writeUpdateState(home, {
          ...update,
          pending: false,
          at: new Date().toISOString(),
          result: 'updated',
          ...(stale ? { manualRestart: true } : {}),
        });
      }

      const exit = await child.exited;
      current = null;
      if (stopping) break;
      const asked = child.restartAsked();
      if (asked) {
        failures = 0;
        if (asked.supervisor) {
          if (opts.relaunchable) {
            // the state file still says pending: the next supervisor checks the new daemon and rolls back if needed
            log('the update changed the supervisor: exiting to be started again');
            return RELAUNCH_EXIT;
          }
          stale = true;
        }
        continue;
      }
      // a daemon that never came up under this supervisor (port taken, bad config) is not a crash to retry
      if (!everReady) return exit.code ?? 1;
      failures = Date.now() - startedAt >= stableMs ? 1 : failures + 1;
      const wait = backoffMs(failures);
      log(`daemon exited unexpectedly (${exit.signal ?? `code ${exit.code}`}), starting it again in ${wait} ms`);
      await sleep(wait);
    }
    await current?.exited;
    return 0;
  }

  return {
    done: loop(),
    stop(signal = 'SIGTERM') {
      if (stopping) return;
      stopping = true;
      wake();
      // the loop may be waiting for this daemon's exit or its ready message
      if (current) void end(current, signal);
    },
  };
}
