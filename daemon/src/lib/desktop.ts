// Starting the desktop app: `ezai desktop`, and once per login when ezAI itself started at login and the user wants it.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { loadConfig, localUrl } from '../core/config.ts';
import { errText } from './errors.ts';
import { PACKAGE_ROOT } from './package.ts';

const started = (lstart: string): number => Date.parse(lstart.replace(/^\w{3} /, ''));
const listProcesses = () => execFileSync('ps', ['-A', '-o', 'pid=,uid=,lstart=,command='], { encoding: 'utf8' });

/**
 * Pids of the app at `bin` that started before this user's current macOS session (its loginwindow). Such a copy is left
 * from a session that ended without it (a WindowServer crash logs out), has no screen, and holds the single-instance lock.
 */
export function staleAppPids(bin: string, uid = process.getuid?.() ?? -1, ps: () => string = listProcesses): number[] {
  const rows = ps()
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), uid: Number(m[2]), at: started(m[3] ?? ''), command: m[4] ?? '' }))
    .filter((r) => r.uid === uid);
  const session = rows.find((r) => /\/loginwindow\.app\/Contents\/MacOS\/loginwindow(\s|$)/.test(r.command));
  if (!session || Number.isNaN(session.at)) return [];
  return rows.filter((r) => r.command.startsWith(`${bin} `) && r.at < session.at).map((r) => r.pid);
}

/** Starts the app detached; the error says what is missing. */
export function launchDesktop(): { ok: true } | { ok: false; error: string } {
  let bin: string;
  try {
    // on macOS a private ezAI.app, so the menu bar says ezAI
    bin = createRequire(join(PACKAGE_ROOT, 'package.json'))('./desktop/bundle.cjs').ensureBundle(PACKAGE_ROOT) as string;
  } catch (e) {
    return { ok: false, error: `Electron is missing or the app could not be built (${errText(e)}). Run npm install in the ezAI folder.` };
  }
  if (process.platform === 'darwin') {
    try {
      for (const pid of staleAppPids(bin)) process.kill(pid, 'SIGKILL');
    } catch {
      /* no ps, or the copy is gone already: the new app starts as before */
    }
  }
  const env: NodeJS.ProcessEnv = { ...process.env, EZAI_URL: localUrl(loadConfig()) };
  // the app is no part of the service: it must not look like the job to anything it starts
  delete env.XPC_SERVICE_NAME;
  delete env.EZAI_SERVICE;
  spawn(bin, [join(PACKAGE_ROOT, 'desktop', 'main.cjs')], { stdio: 'ignore', detached: true, cwd: PACKAGE_ROOT, env }).unref();
  return { ok: true };
}

/** In the ezAI home while the service that opened the app runs: restarts after an update or a crash find it and open nothing. */
const markerPath = (home: string) => join(home, 'desktop-opened');

/**
 * Called each time the daemon is ready. Opens the app when ezAI started at login, `openDesktop` is on and this login has
 * not opened it yet. A marker from before the last boot is stale (a power cut leaves one behind). Returns whether it opened.
 */
export function openDesktopAtLogin(o: {
  home: string;
  atLogin: boolean;
  openDesktop: boolean;
  launch: () => unknown;
  bootTime?: number;
}): boolean {
  if (!o.atLogin || !o.openDesktop) return false;
  const bootTime = o.bootTime ?? Date.now() - uptime() * 1000;
  let at = Number.NaN;
  try {
    at = Number(readFileSync(markerPath(o.home), 'utf8').trim());
  } catch {}
  if (at >= bootTime) return false;
  writeFileSync(markerPath(o.home), `${Date.now()}\n`, { mode: 0o600 });
  o.launch();
  return true;
}

/** A stop by signal is a logout, a shutdown or a stop by hand: the next start may open the app again. */
export function forgetDesktopOpened(home: string): void {
  rmSync(markerPath(home), { force: true });
}
