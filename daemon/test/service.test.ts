// `ezai service uninstall`: a fake launchctl and a stand-in daemon that holds the instance lock; the real launchd is never asked.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { uninstall } from '../src/commands/service.ts';
import { instanceLockHolder } from '../src/lib/instance-lock.ts';
import { type Launchctl, launchdInstall, plistPath } from '../src/lib/startup.ts';
import { tempDir } from './helpers.ts';

const home = tempDir('service-home');
process.env.EZAI_HOME = home;
process.env.EZAI_LAUNCHD_DIR = tempDir('service-launchd');
const lockModule = pathToFileURL(join(import.meta.dirname, '../src/lib/instance-lock.ts')).href;

const standIns: ChildProcess[] = [];
/** A process that holds the lock like a daemon and notes the signal that stopped it. */
async function standIn(): Promise<ChildProcess> {
  const script = `
    import { writeFileSync } from 'node:fs';
    import { acquireInstanceLock } from ${JSON.stringify(lockModule)};
    const lock = acquireInstanceLock(${JSON.stringify(home)});
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { writeFileSync(${JSON.stringify(join(home, 'stopped-by'))}, sig); lock.release(); process.exit(0); });
    setInterval(() => {}, 1000);
    console.log('ready');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(child.stdout, 'data');
  standIns.push(child);
  return child;
}

beforeEach(async () => {
  await launchdInstall({ load: false });
});
after(() => {
  for (const child of standIns) child.kill('SIGKILL');
});

test('service uninstall stops the running daemon with SIGINT before launchd is told to boot it out', async (t) => {
  t.mock.method(console, 'log', () => {});
  const child = await standIn();
  const asked: string[] = [];
  let atBootout: { holder: unknown; stoppedBy: string | null } | null = null;
  const launchctl: Launchctl = async (args) => {
    asked.push(args[0] ?? '');
    if (args[0] === 'print') return `state = running\n\tpid = ${child.pid}\n`;
    if (args[0] === 'bootout') {
      const file = join(home, 'stopped-by');
      atBootout = { holder: instanceLockHolder(home), stoppedBy: existsSync(file) ? readFileSync(file, 'utf8') : null };
    }
    return '';
  };
  assert.equal(await uninstall(launchctl), 0);
  assert.deepEqual(asked, ['print', 'bootout']);
  assert.deepEqual(atBootout, { holder: null, stoppedBy: 'SIGINT' });
  assert.equal(existsSync(plistPath()), false);
});

test('service uninstall with no running job signals nothing', async (t) => {
  t.mock.method(console, 'log', () => {});
  const child = await standIn();
  const asked: string[] = [];
  assert.equal(
    await uninstall(async (args) => {
      asked.push(args[0] ?? '');
      return '';
    }),
    0,
  );
  assert.deepEqual(asked, ['print', 'bootout']);
  assert.equal(instanceLockHolder(home)?.pid, child.pid);
  assert.equal(existsSync(plistPath()), false);
});
