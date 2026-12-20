// `ezai service uninstall`: a fake launchctl, the supervisor with a stand-in daemon that holds the instance lock; the real launchd is never asked.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { uninstall } from '../src/commands/service.ts';
import { stopCommand } from '../src/commands/stop.ts';
import { instanceLockHolder } from '../src/lib/instance-lock.ts';
import { type Launchctl, launchdInstall, plistPath } from '../src/lib/startup.ts';
import { tempDir } from './helpers.ts';

const home = tempDir('service-home');
process.env.EZAI_HOME = home;
process.env.EZAI_LAUNCHD_DIR = tempDir('service-launchd');
const lockModule = pathToFileURL(join(import.meta.dirname, '../src/lib/instance-lock.ts')).href;
const supervisorModule = pathToFileURL(join(import.meta.dirname, '../src/supervisor.ts')).href;
const note = (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8').trim().split('\n') : []);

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

/**
 * What launchd runs: `supervise` as `ezai start` wires it, notes the signals it gets in `supervisor-got`, over a stand-in daemon that
 * notes its starts and the signal that stopped it, and takes a moment to stop.
 */
async function supervisor(): Promise<{ child: ChildProcess; out: () => string; exited: Promise<number | null> }> {
  const daemon = `
    import { appendFileSync } from 'node:fs';
    import { acquireInstanceLock } from ${JSON.stringify(lockModule)};
    const lock = acquireInstanceLock(${JSON.stringify(home)}, { supervisor: process.ppid });
    appendFileSync(${JSON.stringify(join(home, 'daemon-starts'))}, 'start\\n');
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => {
      appendFileSync(${JSON.stringify(join(home, 'daemon-got'))}, sig + '\\n');
      setTimeout(() => { lock.release(); process.exit(0); }, 200);
    });
    setInterval(() => {}, 1000);
    process.send({ t: 'ready', rev: null, healthUrl: 'http://127.0.0.1:1/healthz' });`;
  const script = `
    import { appendFileSync } from 'node:fs';
    import { supervise } from ${JSON.stringify(supervisorModule)};
    const sup = supervise({
      home: ${JSON.stringify(home)}, root: ${JSON.stringify(home)}, relaunchable: true, backoffMs: () => 10,
      child: { cmd: process.execPath, args: ['--input-type=module', '-e', ${JSON.stringify(daemon)}] },
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      log: (line) => console.log(line),
      onReady: () => console.log('ready'),
    });
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { appendFileSync(${JSON.stringify(join(home, 'supervisor-got'))}, sig + '\\n'); sup.stop(sig); });
    sup.done.then((code) => process.exit(code));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  standIns.push(child);
  let out = '';
  child.stdout.on('data', (d) => {
    out += d;
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  for (let i = 0; i < 100 && !out.includes('ready'); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(out, /ready/);
  return { child, out: () => out, exited };
}

beforeEach(async () => {
  // a stand-in left by the test before still holds the lock
  for (const child of standIns.splice(0))
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  await launchdInstall({ load: false });
  for (const name of ['stopped-by', 'daemon-starts', 'daemon-got', 'supervisor-got']) rmSync(join(home, name), { force: true });
});
after(() => {
  for (const child of standIns) child.kill('SIGKILL');
});

test('service uninstall stops the supervisor with SIGINT and waits for it before the bootout: the daemon stops for good and is not started again', async (t) => {
  t.mock.method(console, 'log', () => {});
  const sup = await supervisor();
  const asked: string[] = [];
  let goneAtBootout = false;
  const launchctl: Launchctl = async (args) => {
    asked.push(args[0] ?? '');
    if (args[0] === 'print') return `state = running\n\tpid = ${sup.child.pid}\n`;
    // as launchd: SIGTERM to the job's process, if it still runs; its SIGTERM must not race the SIGINT
    if (args[0] === 'bootout') {
      goneAtBootout = sup.child.exitCode !== null || sup.child.signalCode !== null;
      sup.child.kill('SIGTERM');
    }
    return '';
  };
  assert.equal(await uninstall(launchctl), 0);
  assert.deepEqual(asked, ['print', 'bootout']);
  assert.equal(goneAtBootout, true);
  assert.equal(instanceLockHolder(home), null);
  assert.equal(await sup.exited, 0);
  assert.deepEqual(note('supervisor-got'), ['SIGINT']);
  assert.deepEqual(note('daemon-got'), ['SIGINT']);
  assert.deepEqual(note('daemon-starts'), ['start']);
  assert.doesNotMatch(sup.out(), /unexpectedly/);
  assert.equal(existsSync(plistPath()), false);
});

test('service uninstall ends once the daemon is gone, also when the bootout returns before that', async (t) => {
  t.mock.method(console, 'log', () => {});
  const sup = await supervisor();
  const launchctl: Launchctl = async (args) => {
    if (args[0] === 'print') return `state = running\n\tpid = ${sup.child.pid}\n`;
    if (args[0] === 'bootout') sup.child.kill('SIGTERM');
    return '';
  };
  assert.equal(await uninstall(launchctl), 0);
  // the stand-in daemon takes 200 ms to stop
  assert.equal(instanceLockHolder(home), null);
  assert.equal(await sup.exited, 0);
  assert.deepEqual(note('daemon-got'), ['SIGINT']);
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

/** launchctl print of the job: the plist from before `ezai stop` restarts after any exit, the current one only after a failure. */
const printed = (pid: number | undefined, keepAlive: boolean) =>
  `state = running\n\tpid = ${pid}\n${keepAlive ? '' : '\tsemaphores = {\n\t\tsuccessful exit => 0\n\t}\n'}\tproperties = ${keepAlive ? 'keepalive | ' : ''}runatload | inferred program\n`;

test('ezai stop refuses while launchd runs ezAI under a job that starts it again after any exit, whatever the plist says now', async (t) => {
  t.mock.method(console, 'log', () => {});
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => void errors.push(line));
  const sup = await supervisor();
  // the plist on disk is the current one, as Startup off and on leaves it; launchd still runs the job it loaded before
  assert.equal(await stopCommand(home, async (args) => (args[0] === 'print' ? printed(sup.child.pid, true) : '')), 1);
  assert.match(errors.join('\n'), /launchd starts ezAI again after it stops: run `ezai service install` first/);
  assert.deepEqual(note('daemon-got'), []);
  assert.ok(instanceLockHolder(home));
  sup.child.kill('SIGINT');
  await sup.exited;
});

test('ezai stop under a job that restarts only after a failure stops the supervisor and its daemon for good', async (t) => {
  t.mock.method(console, 'log', () => {});
  const sup = await supervisor();
  assert.equal(await stopCommand(home, async (args) => (args[0] === 'print' ? printed(sup.child.pid, false) : '')), 0);
  assert.equal(await sup.exited, 0);
  assert.deepEqual(note('supervisor-got'), ['SIGINT']);
  assert.deepEqual(note('daemon-got'), ['SIGINT']);
  assert.deepEqual(note('daemon-starts'), ['start']);
  assert.equal(instanceLockHolder(home), null);
});

test('ezai stop ignores a loaded job that is not the one running this ezAI', async (t) => {
  t.mock.method(console, 'log', () => {});
  const sup = await supervisor();
  assert.equal(await stopCommand(home, async (args) => (args[0] === 'print' ? printed(1, true) : '')), 0);
  assert.equal(await sup.exited, 0);
  assert.deepEqual(note('daemon-got'), ['SIGINT']);
});
