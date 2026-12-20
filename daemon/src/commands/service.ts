import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ezaiHome, loadConfig, localUrl } from '../core/config.ts';
import { errText } from '../lib/errors.ts';
import { instanceLockHolder } from '../lib/instance-lock.ts';
import {
  defaultLaunchctl,
  LABEL,
  type Launchctl,
  launchdDryRun,
  launchdInstall,
  launchdJob,
  launchdUninstall,
  plistPath,
} from '../lib/startup.ts';

export { LABEL };

export async function serviceCommand(args: string[]): Promise<number> {
  if (process.platform !== 'darwin' && !launchdDryRun()) {
    console.error('ezai service manages a launchd service, which exists on macOS only; on Linux, turn on Startup in Settings');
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
  try {
    await launchdInstall({ load: true, launchctl: defaultLaunchctl() });
  } catch (e) {
    console.error(errText(e));
    return 1;
  }
  console.log(`wrote ${plistPath()}`);
  if (launchdDryRun()) console.log('dry run: launchctl skipped');
  else console.log(`service ${LABEL} loaded; logs in ${join(ezaiHome(), 'logs')}`);
  return 0;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * launchd stops its job with SIGTERM, which leaves running sessions for the next daemon; switched off, they end, as with Ctrl-C.
 * So the job's process, the supervisor of `ezai start`, gets SIGINT and is waited for before the bootout: sent right after,
 * the bootout's SIGTERM could reach it first and turn the stop into a restart.
 */
export async function uninstall(launchctl: Launchctl = defaultLaunchctl()): Promise<number> {
  const pid = Number((await launchdJob(launchctl))?.pid);
  const daemon = pid ? instanceLockHolder(ezaiHome()) : null;
  if (pid) {
    try {
      process.kill(pid, 'SIGINT');
      for (let i = 0; i < 150 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    } catch {}
  }
  const had = await launchdUninstall({ unload: true, launchctl });
  // the command ends once the daemon is gone
  for (let i = 0; daemon && i < 100 && instanceLockHolder(ezaiHome())?.pid === daemon.pid; i++)
    await new Promise((r) => setTimeout(r, 100));
  console.log(had ? `removed ${plistPath()}` : 'service was not installed');
  return 0;
}

async function status(): Promise<number> {
  if (!existsSync(plistPath())) {
    console.log('service: not installed');
    return 1;
  }
  console.log(`service: installed (${plistPath()})`);
  if (!launchdDryRun()) {
    const job = await launchdJob();
    if (!job) {
      console.log('launchd: not loaded');
      return 1;
    }
    console.log(`launchd: loaded${job.state ? `, state ${job.state}` : ''}${job.pid ? `, pid ${job.pid}` : ''}`);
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
