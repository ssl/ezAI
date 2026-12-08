import { execFile } from 'node:child_process';

/** The outcome of one command. A command that could not be started at all (not installed) has code 127 and the reason in `stderr`. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Never rejects. The updater and the supervisor reach git, npm and node only through this type, so tests hand them a scripted one. */
export type Run = (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<RunResult>;

/** Enough for a fetch on a slow line, short enough that a dead one ends. */
const RUN_TIMEOUT_MS = 2 * 60_000;
/** The exit code of a command that was killed because it ran out of time (as timeout(1) reports it). */
export const TIMED_OUT = 124;

/** git never asks for a password here, so a fetch that needs one fails instead of hanging. A command still running after `timeoutMs` is killed and reported as failed. */
export const execRun: Run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
    execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        maxBuffer: 16 * 1024 * 1024,
        timeout: timeoutMs,
        // not SIGTERM: a command that hangs may ignore it, and then this would never settle
        killSignal: 'SIGKILL',
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr });
        // `killed` with the timeout signal: execFile ended it at the timeout (a too large output is killed too, with its own code)
        if (err.killed && err.signal === 'SIGKILL' && err.code === null)
          return resolve({ code: TIMED_OUT, stdout, stderr: `${stderr}\ntimed out after ${Math.round(timeoutMs / 1000)} s` });
        // `code` is the exit status, a string like ENOENT when the command never ran, or absent when a signal ended it
        const code = typeof err.code === 'number' ? err.code : typeof err.code === 'string' ? 127 : 1;
        resolve({ code, stdout, stderr: stderr || err.message });
      },
    );
  });
