// Starting ezAI at login: a launchd agent on macOS, a systemd user unit on Linux. `ezai service` and the startup ops share it.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { ezaiHome } from '../core/config.ts';
import { errText } from './errors.ts';
import { PACKAGE_ROOT } from './package.ts';

const run = promisify(execFile);
export const LABEL = 'nl.ezai.daemon';
export const UNIT = 'ezai.service';
export type StartupManager = 'launchd' | 'systemd';

export const launchdDir = (): string => process.env.EZAI_LAUNCHD_DIR ?? join(homedir(), 'Library/LaunchAgents');
export const plistPath = (): string => join(launchdDir(), `${LABEL}.plist`);
/** Out-of-process tests (the CLI, e2e) set EZAI_LAUNCHD_DRYRUN=1: the entry points then pass `dryLaunchctl`. */
export const launchdDryRun = (): boolean => process.env.EZAI_LAUNCHD_DRYRUN === '1';
export const systemdDir = (): string =>
  process.env.EZAI_SYSTEMD_DIR ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd/user');
export const unitPath = (): string => join(systemdDir(), UNIT);

/** What starts ezAI at login on this system, or null where ezAI has nothing for it. */
export function startupManager(platform: NodeJS.Platform = process.platform): StartupManager | null {
  return platform === 'darwin' ? 'launchd' : platform === 'linux' ? 'systemd' : null;
}

/** The service manager this process runs under: launchd names its job in XPC_SERVICE_NAME, the systemd unit sets EZAI_SERVICE. */
export function runningAs(env: NodeJS.ProcessEnv = process.env): StartupManager | null {
  return env.XPC_SERVICE_NAME === LABEL ? 'launchd' : env.EZAI_SERVICE === 'systemd' ? 'systemd' : null;
}

const domain = (): string => {
  const uid = process.getuid?.();
  // no guessed id: launchctl would act on another user's services
  if (uid === undefined) throw new Error('the launchd service needs a user id, which this system does not have');
  return `gui/${uid}`;
};

/** The node, the CLI entry and a PATH a service starts with: a login has no shell profile to set them. */
export function serviceProgram(): { node: string; script: string; path: string } {
  // Homebrew's stable opt/ symlink instead of a versioned Cellar path, so `brew upgrade` does not break the service
  const cellar = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(process.execPath);
  const node = cellar && existsSync(`${cellar[1]}/opt/${cellar[2]}/bin/node`) ? `${cellar[1]}/opt/${cellar[2]}/bin/node` : process.execPath;
  const ts = join(PACKAGE_ROOT, 'daemon/src/cli.ts');
  const script = existsSync(ts) ? ts : join(PACKAGE_ROOT, 'daemon/dist/daemon/src/cli.js');
  const dirs = [
    join(homedir(), '.local/bin'),
    '/opt/homebrew/bin',
    dirname(node),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  return { node, script, path: [...new Set(dirs)].join(':') };
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Without it launchd holds the job, and the app it opens, below every other program: a busy Mac then starves ezAI first. */
const INTERACTIVE = '  <key>ProcessType</key>\n  <string>Interactive</string>\n';

/** Brings the plist of an older ezAI up to date; launchd reads it at the next login. One that was edited by hand stays as it is. */
export function refreshPlist(): boolean {
  let now: string;
  try {
    now = readFileSync(plistPath(), 'utf8');
  } catch {
    return false;
  }
  const next = launchdPlist();
  if (now === next || now !== next.replace(INTERACTIVE, '')) return false;
  writeFileSync(plistPath(), next, { mode: 0o644 });
  return true;
}

export function launchdPlist(): string {
  const { node, script, path } = serviceProgram();
  const env: Record<string, string> = { PATH: path, HOME: homedir() };
  if (process.env.EZAI_HOME) env.EZAI_HOME = ezaiHome(); // keep a non-default home across restarts
  const logDir = join(ezaiHome(), 'logs');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${[node, script, 'start'].map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(PACKAGE_ROOT)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
  .join('\n')}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
${INTERACTIVE}  <key>StandardOutPath</key>
  <string>${xml(join(logDir, 'daemon.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(logDir, 'daemon.err.log'))}</string>
</dict>
</plist>
`;
}

/** systemd's quoting: a word in double quotes with \ and " escaped, % doubled (it starts a specifier). */
const sdWord = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

/** `KillMode=process` stops only the supervisor, so code sessions in their own processes outlive a restart. `Restart=on-failure`, as `KeepAlive` with `SuccessfulExit` false in the plist: the supervisor exits 0 when it was stopped for good and `RELAUNCH_EXIT` to be started again. */
export function systemdUnit(): string {
  const { node, script, path } = serviceProgram();
  const env: Record<string, string> = { EZAI_SERVICE: 'systemd', PATH: path };
  if (process.env.EZAI_HOME) env.EZAI_HOME = ezaiHome();
  return `[Unit]
Description=ezAI

[Service]
WorkingDirectory=${sdWord(PACKAGE_ROOT)}
ExecStart=${[node, script, 'start'].map(sdWord).join(' ')}
${Object.entries(env)
  .map(([k, v]) => `Environment=${sdWord(`${k}=${v}`)}`)
  .join('\n')}
Restart=on-failure
KillMode=process

[Install]
WantedBy=default.target
`;
}

/** Runs launchctl with these arguments and gives its stdout. */
export type Launchctl = (args: string[]) => Promise<string>;
export const realLaunchctl: Launchctl = async (args) => (await run('launchctl', args)).stdout;
/** Calls nothing; `launchdJob` reads its empty answer as "not loaded". */
export const dryLaunchctl: Launchctl = async () => '';
/** The real launchctl, or the dry one when EZAI_LAUNCHD_DRYRUN asks for it. */
export const defaultLaunchctl = (): Launchctl => (launchdDryRun() ? dryLaunchctl : realLaunchctl);
async function systemctl(args: string[]): Promise<string> {
  try {
    return (await run('systemctl', ['--user', ...args])).stdout;
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: unknown };
    if (err.code === 'ENOENT') throw new Error('systemctl was not found: this system has no systemd');
    throw Object.assign(new Error(`systemctl ${args.join(' ')} failed: ${err.stderr?.trim() || errText(e)}`), { stdout: err.stdout ?? '' });
  }
}

/** Writes the plist; with `load` (the CLI) it also (re)loads the job, which starts ezAI now. */
export async function launchdInstall({ load, launchctl = realLaunchctl }: { load: boolean; launchctl?: Launchctl }): Promise<void> {
  mkdirSync(join(ezaiHome(), 'logs'), { recursive: true, mode: 0o700 });
  mkdirSync(launchdDir(), { recursive: true });
  writeFileSync(plistPath(), launchdPlist(), { mode: 0o644 });
  if (!load) return;
  try {
    await launchctl(['bootout', `${domain()}/${LABEL}`]);
  } catch {} // not loaded yet is fine
  try {
    await launchctl(['bootstrap', domain(), plistPath()]);
  } catch (e) {
    throw new Error(`launchctl bootstrap failed: ${(e as { stderr?: string }).stderr?.trim() || errText(e)}`);
  }
}

/** Removes the plist; with `unload` it also takes the job out of launchd, which stops a daemon running under it. */
export async function launchdUninstall({
  unload,
  launchctl = realLaunchctl,
}: {
  unload: boolean;
  launchctl?: Launchctl;
}): Promise<boolean> {
  if (unload) {
    try {
      await launchctl(['bootout', `${domain()}/${LABEL}`]);
    } catch {}
  }
  const had = existsSync(plistPath());
  rmSync(plistPath(), { force: true });
  return had;
}

/**
 * What launchd says about the job, null when it is not loaded (or in a dry run). `keepAlive`: the job as loaded is started again
 * after any exit (a plist from before `ezai stop`); the current one has `KeepAlive` → `SuccessfulExit` false instead.
 */
export async function launchdJob(
  launchctl: Launchctl = realLaunchctl,
): Promise<{ state?: string; pid?: string; keepAlive: boolean } | null> {
  try {
    const out = await launchctl(['print', `${domain()}/${LABEL}`]);
    if (!out) return null;
    return {
      state: /state = (\S+)/.exec(out)?.[1],
      pid: /\bpid = (\d+)/.exec(out)?.[1],
      keepAlive: /^\s*properties = .*\bkeepalive\b/m.test(out),
    };
  } catch {
    return null;
  }
}

/** Writes the unit and enables it for the next login; not started now, since this ezAI already runs. */
export async function systemdEnable(): Promise<void> {
  mkdirSync(join(ezaiHome(), 'logs'), { recursive: true, mode: 0o700 });
  mkdirSync(systemdDir(), { recursive: true });
  writeFileSync(unitPath(), systemdUnit(), { mode: 0o644 });
  await systemctl(['daemon-reload']);
  await systemctl(['enable', UNIT]);
}

/** Disables the unit without --now, so a daemon running under it keeps running; its file stays while it does. */
export async function systemdDisable({ keepFile }: { keepFile: boolean }): Promise<void> {
  if (!existsSync(unitPath())) return;
  await systemctl(['disable', UNIT]);
  if (keepFile) return;
  rmSync(unitPath(), { force: true });
  await systemctl(['daemon-reload']);
}

export async function systemdEnabled(): Promise<boolean> {
  if (!existsSync(unitPath())) return false;
  try {
    return (await systemctl(['is-enabled', UNIT])).trim() === 'enabled';
  } catch (e) {
    // is-enabled exits non-zero for a disabled unit
    return (e as { stdout?: string }).stdout?.trim() === 'enabled';
  }
}

export interface StartupState {
  manager: StartupManager | null;
  atLogin: boolean;
  /** This ezAI runs under that service manager. */
  service: boolean;
}

export async function startupState(manager = startupManager(), env: NodeJS.ProcessEnv = process.env): Promise<StartupState> {
  const atLogin = manager === 'launchd' ? existsSync(plistPath()) : manager === 'systemd' ? await systemdEnabled() : false;
  return { manager, atLogin, service: !!manager && runningAs(env) === manager };
}

/** Turning it off while ezAI runs as that service only unregisters it for the next login: the running daemon is left alone. */
export async function setAtLogin(
  on: boolean,
  manager = startupManager(),
  env: NodeJS.ProcessEnv = process.env,
  launchctl: Launchctl = realLaunchctl,
): Promise<void> {
  if (!manager) throw new Error('starting at login is not available on this system');
  const service = runningAs(env) === manager;
  if (manager === 'launchd') {
    if (on) await launchdInstall({ load: false, launchctl });
    else await launchdUninstall({ unload: !service, launchctl });
  } else if (on) await systemdEnable();
  else await systemdDisable({ keepFile: service });
}
