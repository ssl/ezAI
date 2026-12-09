import { existsSync, readFileSync } from 'node:fs';
import { ezaiHome } from '../core/config.ts';
import { errText } from '../lib/errors.ts';
import { instanceLockHolder } from '../lib/instance-lock.ts';
import { defaultLaunchctl, type Launchctl, launchdJob, unitPath } from '../lib/startup.ts';

/** How long the daemon and its supervisor get to be gone: more than the supervisor waits before it kills the daemon (10 s). */
const WAIT_MS = 15_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/**
 * A service from before `ezai stop` has the service manager start ezAI again after any exit. On macOS what counts is the job as
 * launchd loaded it, and only when it is the one running this ezAI: a plist written again is not read until the job is loaded again.
 */
async function staleService(supervisor: number | undefined, launchctl: Launchctl): Promise<string | null> {
  const job = supervisor ? await launchdJob(launchctl) : null;
  if (job?.keepAlive && Number(job.pid) === supervisor)
    return 'launchd starts ezAI again after it stops: run `ezai service install` first, which restarts ezAI and keeps its sessions';
  if (/^Restart=always$/m.test(read(unitPath())))
    return `${unitPath()} starts ezAI again after it stops: turn Startup off and on in Settings first`;
  return null;
}

/**
 * Stops ezAI for good, as Ctrl-C does: SIGINT to the supervisor of `ezai start` (or to a `--foreground` daemon), which passes it on.
 * The supervisor then exits 0, which launchd and systemd do not restart; ezAI starts again at the next login when Startup is on.
 */
export async function stopCommand(home = ezaiHome(), launchctl: Launchctl = defaultLaunchctl()): Promise<number> {
  const holder = instanceLockHolder(home);
  if (!holder) {
    console.log('ezAI is not running');
    return 0;
  }
  const stale = await staleService(holder.supervisor, launchctl);
  if (stale) {
    console.error(stale);
    return 1;
  }
  const target = holder.supervisor && alive(holder.supervisor) ? holder.supervisor : holder.pid;
  try {
    process.kill(target, 'SIGINT');
  } catch (e) {
    console.error(`could not signal ezAI (pid ${target}): ${errText(e)}`);
    return 1;
  }
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end && (instanceLockHolder(home)?.id === holder.id || alive(target))) await new Promise((r) => setTimeout(r, 100));
  if (instanceLockHolder(home)?.id === holder.id || alive(target)) {
    console.error(`ezAI did not stop within ${WAIT_MS / 1000} s`);
    return 1;
  }
  console.log('ezAI stopped');
  return 0;
}
