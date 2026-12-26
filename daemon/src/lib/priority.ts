// The agents' work must not slow down ezAI itself: a session host, its engine and every build or test the engine runs get
// a lower priority than the daemon and the app. It only matters while the computer is busy.
import { existsSync } from 'node:fs';
import { setPriority } from 'node:os';

const TASKPOLICY = '/usr/sbin/taskpolicy';
const NICE = 5;

/** The command that runs `cmd` in macOS's utility class, which its children keep; elsewhere the command itself. */
export function yielding(cmd: string, args: string[], platform = process.platform): { cmd: string; args: string[] } {
  // taskpolicy replaces itself with the program, so the pid is the program's
  return platform === 'darwin' && existsSync(TASKPOLICY) ? { cmd: TASKPOLICY, args: ['-c', 'utility', cmd, ...args] } : { cmd, args };
}

/** The same for a process that was just started, where there is no taskpolicy. */
export function yieldPid(pid: number | undefined, platform = process.platform): void {
  if (pid === undefined || platform === 'darwin') return;
  try {
    setPriority(pid, NICE);
  } catch {
    /* gone already, or not allowed: it runs as it is */
  }
}
