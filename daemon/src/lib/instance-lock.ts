// One daemon per ezAI home. The daemon process holds the lock, not its supervisor, so a restart needs no handover.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from './guards.ts';

export interface LockHolder {
  pid: number;
  /** When the process started, as `ps` prints it: a pid alone may have gone to another process since. Null when `ps` could not tell. */
  started: string | null;
  /** Tells two daemons in one process apart. */
  id: string;
  /** The pid of the supervisor of `ezai start` that runs this daemon; absent for `--foreground`. */
  supervisor?: number;
}

export interface InstanceLock {
  /** Safe to call more than once. */
  release(): void;
}

export class AlreadyRunningError extends Error {
  constructor(home: string, pid: number | null) {
    super(
      `ezAI is already running on ${home}${pid === null ? '' : ` (pid ${pid})`}. Stop it first, or set EZAI_HOME to use another home. Nothing was changed.`,
    );
  }
}

const lockPath = (home: string) => join(home, 'daemon.lock');

function startedAt(pid: number): string | null {
  try {
    // a fixed locale and zone: two processes must print the same start time for the same pid
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
    return (
      execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env }).trim() ||
      null
    );
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return isRecord(e) && e.code === 'EPERM';
  }
}

function holds(holder: LockHolder): boolean {
  if (!alive(holder.pid)) return false;
  const now = startedAt(holder.pid);
  return now === null || holder.started === null || now === holder.started;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function parseHolder(text: string | null): LockHolder | null {
  if (text === null) return null;
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || !Number.isInteger(raw.pid) || typeof raw.pid !== 'number' || raw.pid <= 0 || typeof raw.id !== 'string')
      return null;
    const supervisor =
      Number.isInteger(raw.supervisor) && typeof raw.supervisor === 'number' && raw.supervisor > 0 ? raw.supervisor : undefined;
    return {
      pid: raw.pid,
      started: typeof raw.started === 'string' ? raw.started : null,
      id: raw.id,
      ...(supervisor ? { supervisor } : {}),
    };
  } catch {
    return null;
  }
}

/** The running daemon that holds the lock of this home, or null. Changes nothing. */
export function instanceLockHolder(home: string): LockHolder | null {
  const holder = parseHolder(readText(lockPath(home)));
  return holder && holds(holder) ? holder : null;
}

/** Throws `AlreadyRunningError` when a live daemon holds the lock; takes over a lock whose process is gone. */
export function acquireInstanceLock(home: string, { supervisor }: { supervisor?: number } = {}): InstanceLock {
  const path = lockPath(home);
  const me: LockHolder = { pid: process.pid, started: startedAt(process.pid), id: randomUUID(), ...(supervisor ? { supervisor } : {}) };
  const mine = `${path}.${me.id}`;
  const release = () => {
    if (parseHolder(readText(path))?.id === me.id) rmSync(path, { force: true });
  };
  // written in full first and then linked: link fails when the lock exists, and a reader never sees half a file
  writeFileSync(mine, `${JSON.stringify(me)}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(mine, path);
        return { release };
      } catch (e) {
        if (!isRecord(e) || e.code !== 'EEXIST') throw e;
      }
      const text = readText(path);
      const holder = parseHolder(text);
      if (holder && holds(holder)) throw new AlreadyRunningError(home, holder.pid);
      const aside = `${mine}.stale`;
      try {
        renameSync(path, aside);
      } catch (e) {
        if (isRecord(e) && e.code === 'ENOENT') continue;
        throw e;
      }
      // another start replaced the stale lock in between: what was moved aside is its lock, so it goes back
      if (readText(aside) !== text) {
        try {
          linkSync(aside, path);
        } catch {
          // three simultaneous starts on one home can leave two running; accepted
        }
      }
      rmSync(aside, { force: true });
    }
    throw new AlreadyRunningError(home, null);
  } finally {
    rmSync(mine, { force: true });
  }
}
