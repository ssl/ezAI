import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { ezaiHome, loadConfig, localUrl } from '../core/config.ts';
import { errText } from '../lib/errors.ts';
import { PACKAGE_ROOT } from '../lib/package.ts';

const run = promisify(execFile);
export const LABEL = 'nl.ezai.daemon';

const launchdDir = (): string => process.env.EZAI_LAUNCHD_DIR ?? join(homedir(), 'Library/LaunchAgents');
const plistPath = (): string => join(launchdDir(), `${LABEL}.plist`);
const dryRun = (): boolean => process.env.EZAI_LAUNCHD_DRYRUN === '1';
const domain = (): string => {
  const uid = process.getuid?.();
  // no guessed id: launchctl would act on another user's services
  if (uid === undefined) throw new Error('the launchd service needs a user id, which this system does not have');
  return `gui/${uid}`;
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function buildPlist(o: { node: string; script: string; cwd: string; logDir: string; env: Record<string, string> }): string {
  const args = [o.node, o.script, 'start'];
  const env = Object.entries(o.env)
    .map(([k, v]) => `    <key>${esc(k)}</key>\n    <string>${esc(v)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${esc(a)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key>
  <string>${esc(o.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${esc(join(o.logDir, 'daemon.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${esc(join(o.logDir, 'daemon.err.log'))}</string>
</dict>
</plist>
`;
}

function currentPlist(): string {
  // Homebrew's stable opt/ symlink instead of a versioned Cellar path, so `brew upgrade` does not break the service
  const cellar = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(process.execPath);
  const node = cellar && existsSync(`${cellar[1]}/opt/${cellar[2]}/bin/node`) ? `${cellar[1]}/opt/${cellar[2]}/bin/node` : process.execPath;
  const ts = join(PACKAGE_ROOT, 'daemon/src/cli.ts');
  const script = existsSync(ts) ? ts : join(PACKAGE_ROOT, 'daemon/dist/daemon/src/cli.js');
  const path = [
    join(homedir(), '.local/bin'),
    '/opt/homebrew/bin',
    dirname(node),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const env: Record<string, string> = { PATH: [...new Set(path)].join(':'), HOME: homedir() };
  if (process.env.EZAI_HOME) env.EZAI_HOME = ezaiHome(); // keep a non-default home across restarts
  return buildPlist({ node, script, cwd: PACKAGE_ROOT, logDir: join(ezaiHome(), 'logs'), env });
}

export async function serviceCommand(args: string[]): Promise<number> {
  if (process.platform !== 'darwin' && !dryRun()) {
    console.error('ezai service manages a launchd service, which exists on macOS only; on Linux, see "Start at login" in the README');
    return 2;
  }
  switch (args[0]) {
    case 'install':
      return install();
    case 'uninstall':
      return uninstall();
    case 'status':
      return status();
    default:
      console.error('usage: ezai service install | uninstall | status');
      return 2;
  }
}

async function install(): Promise<number> {
  mkdirSync(join(ezaiHome(), 'logs'), { recursive: true, mode: 0o700 });
  mkdirSync(launchdDir(), { recursive: true });
  writeFileSync(plistPath(), currentPlist(), { mode: 0o644 });
  console.log(`wrote ${plistPath()}`);
  if (dryRun()) {
    console.log('dry run: launchctl skipped');
    return 0;
  }
  try {
    await run('launchctl', ['bootout', `${domain()}/${LABEL}`]);
  } catch {} // not loaded yet is fine
  try {
    await run('launchctl', ['bootstrap', domain(), plistPath()]);
  } catch (e) {
    console.error(`launchctl bootstrap failed: ${(e as { stderr?: string }).stderr?.trim() || errText(e)}`);
    return 1;
  }
  console.log(`service ${LABEL} loaded; logs in ${join(ezaiHome(), 'logs')}`);
  return 0;
}

async function uninstall(): Promise<number> {
  if (!dryRun()) {
    try {
      await run('launchctl', ['bootout', `${domain()}/${LABEL}`]);
    } catch {}
  }
  const had = existsSync(plistPath());
  rmSync(plistPath(), { force: true });
  console.log(had ? `removed ${plistPath()}` : 'service was not installed');
  return 0;
}

async function status(): Promise<number> {
  if (!existsSync(plistPath())) {
    console.log('service: not installed');
    return 1;
  }
  console.log(`service: installed (${plistPath()})`);
  if (!dryRun()) {
    try {
      const { stdout } = await run('launchctl', ['print', `${domain()}/${LABEL}`]);
      const state = /state = (\S+)/.exec(stdout)?.[1];
      const pid = /\bpid = (\d+)/.exec(stdout)?.[1];
      console.log(`launchd: loaded${state ? `, state ${state}` : ''}${pid ? `, pid ${pid}` : ''}`);
    } catch {
      console.log('launchd: not loaded');
      return 1;
    }
  }
  try {
    const c = loadConfig();
    const r = (await fetch(`${localUrl(c)}/healthz`, { signal: AbortSignal.timeout(2000) }).then((x) => x.json())) as {
      version?: string;
    };
    console.log(`daemon: running (v${r.version}) on ${c.port}`);
  } catch {
    console.log('daemon: not responding');
  }
  return 0;
}
