import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Run } from '../src/lib/run.ts';
import {
  BUILD_TIMEOUT_MS,
  NPM_CI_TIMEOUT_MS,
  RELAUNCH_EXIT,
  readUpdateState,
  type Supervisor,
  supervise,
  type UpdateStateFile,
  writeUpdateState,
} from '../src/supervisor.ts';

const STUB = fileURLToPath(new URL('./fakes/fake-daemon.ts', import.meta.url));
const FROM = 'a'.repeat(40);
const TO = 'b'.repeat(40);

let dir: string;
let sup: Supervisor | undefined;
let logs: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ezai-sup-'));
  logs = [];
  setMode('ok');
});
afterEach(async () => {
  sup?.stop();
  await sup?.done;
  sup = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const setMode = (mode: string) => writeFileSync(join(dir, 'mode'), mode);
/** The mode of every start of the stub daemon so far. */
const starts = () => (existsSync(join(dir, 'starts')) ? readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n') : []);
const pending = (extra: Partial<UpdateStateFile> = {}): UpdateStateFile => ({
  from: FROM,
  to: TO,
  lockChanged: false,
  pending: true,
  at: new Date().toISOString(),
  ...extra,
});

async function until<T>(what: string, probe: () => T | undefined | null | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const got = probe();
    if (got) return got;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}; log: ${logs.join(' | ')}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Waits until the n-th start of the stub listens, then asks it for `path` (the port file is consumed, so the next call waits for the next start). */
async function hit(n: number, path: string): Promise<void> {
  await until(`start ${n}`, () => starts().length >= n);
  const port = await until('the port file', () => existsSync(join(dir, 'port')) && readFileSync(join(dir, 'port'), 'utf8'));
  rmSync(join(dir, 'port'));
  await fetch(`http://127.0.0.1:${port}${path}`).catch(() => {}); // the stub may exit before it answers
}

/** A `run` that records its commands and lets the test react to them. */
function recorder(on: (line: string) => number = () => 0): { run: Run; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      calls.push(line);
      const code = on(line);
      return { code, stdout: '', stderr: code ? `${cmd} said no` : '' };
    },
  };
}

function boot(opts: Partial<Parameters<typeof supervise>[0]> = {}): Supervisor {
  sup = supervise({
    home: dir,
    root: dir,
    child: { cmd: process.execPath, args: [STUB], env: { ...process.env, FAKE_DAEMON_DIR: dir } },
    run: recorder().run,
    log: (line) => logs.push(line),
    relaunchable: false,
    backoffMs: () => 10,
    killGraceMs: 2000,
    ...opts,
  });
  return sup;
}

test('a daemon that asks for a restart is started again, without counting as a crash', async () => {
  const waits: number[] = [];
  const s = boot({
    backoffMs: (n) => {
      waits.push(n);
      return 10;
    },
  });
  await hit(1, '/restart');
  await hit(2, '/healthz');
  assert.deepEqual(starts(), ['ok', 'ok']);
  assert.deepEqual(waits, []);
  s.stop();
  assert.equal(await s.done, 0);
  assert.equal(starts().length, 2); // stopping does not start another one
});

test('a daemon that dies is started again with a growing backoff', async () => {
  const waits: number[] = [];
  boot({
    backoffMs: (n) => {
      waits.push(n);
      return 10;
    },
  });
  await hit(1, '/crash');
  await hit(2, '/crash');
  await hit(3, '/healthz');
  assert.deepEqual(waits, [1, 2]);
  assert.match(logs.join('\n'), /exited unexpectedly \(code 3\)/);
});

test('a daemon that ran long enough starts the backoff from the beginning', async () => {
  const waits: number[] = [];
  boot({
    stableMs: 0,
    backoffMs: (n) => {
      waits.push(n);
      return 10;
    },
  });
  await hit(1, '/crash');
  await hit(2, '/crash');
  await hit(3, '/healthz');
  assert.deepEqual(waits, [1, 1]);
});

test('a daemon that never starts ends the supervisor with its exit code instead of a retry loop', async () => {
  setMode('broken');
  const s = boot();
  assert.equal(await s.done, 1);
  assert.deepEqual(starts(), ['broken']);
});

test('a healthy first start after an update settles the state file and keeps a copy of the database', async () => {
  writeUpdateState(dir, pending());
  writeFileSync(join(dir, 'ezai.db'), 'old data');
  const { run, calls } = recorder();
  boot({ run });
  const state = await until('the settled state', () => {
    const s = readUpdateState(dir);
    return s && !s.pending ? s : null;
  });
  assert.deepEqual(
    { result: state.result, from: state.from, to: state.to, error: state.error },
    { result: 'updated', from: FROM, to: TO, error: undefined },
  );
  assert.equal(readFileSync(join(dir, 'ezai.db.pre-update'), 'utf8'), 'old data');
  assert.deepEqual(calls, []);
  assert.deepEqual(starts(), ['ok']);
});

/** Waits until a stub daemon answers its health check with ok. */
async function healthyDaemon(): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const port = existsSync(join(dir, 'port')) ? readFileSync(join(dir, 'port'), 'utf8') : '';
    const ok =
      port !== '' &&
      (await fetch(`http://127.0.0.1:${port}/healthz`).then(
        (r) => r.ok,
        () => false,
      ));
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for a healthy daemon; log: ${logs.join(' | ')}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

for (const [mode, why] of [
  ['broken', /stopped while starting/],
  ['hang', /not ready within/],
  ['unhealthy', /health check failed/],
] as const) {
  test(`after an update, a daemon that is ${mode} is rolled back and the old code is started`, async () => {
    writeUpdateState(dir, pending({ lockChanged: true }));
    setMode(mode);
    // going back to the old commit is what makes the daemon work again
    const { run, calls } = recorder((line) => {
      if (line.startsWith('git reset')) setMode('ok');
      return 0;
    });
    // only the hanging one runs into the ready timeout; the others get the time a loaded machine needs to start Node
    boot({ run, ...(mode === 'hang' ? { readyTimeoutMs: 1000 } : {}) });
    const state = await until('the settled state', () => {
      const s = readUpdateState(dir);
      return s && !s.pending ? s : null;
    });
    assert.equal(state.result, 'rolled_back');
    assert.match(state.error ?? '', why);
    assert.deepEqual(calls, ['git update-index -q --refresh', `git reset --keep ${FROM}`, 'npm ci']);
    await healthyDaemon();
    assert.equal(starts().at(-1), 'ok');
  });
}

test('a rollback without a lock change does not reinstall, and one that fails is reported as such', async () => {
  writeUpdateState(dir, pending());
  setMode('broken');
  const { run, calls } = recorder((line) => (line.startsWith('git reset') ? 1 : 0));
  const s = boot({ run });
  // the new code is all there is, and it does not start: the supervisor gives up with its exit code
  assert.equal(await s.done, 1);
  assert.deepEqual(calls, ['git update-index -q --refresh', `git reset --keep ${FROM}`]);
  const state = readUpdateState(dir);
  assert.equal(state?.result, 'rollback_failed');
  assert.match(state?.error ?? '', /stopped while starting; git reset --keep a{12} failed: git said no/);
  assert.deepEqual(starts(), ['broken', 'broken']);
});

test('an update of the supervisor itself: exits to be relaunched and leaves the check to the next supervisor', async () => {
  const s = boot({ relaunchable: true });
  await until('start 1', () => starts().length >= 1);
  writeUpdateState(dir, pending());
  await hit(1, '/restart-supervisor');
  assert.equal(await s.done, RELAUNCH_EXIT);
  assert.deepEqual(starts(), ['ok']);
  assert.equal(readUpdateState(dir)?.pending, true);
});

test('an update of the supervisor itself with nothing to relaunch it: the daemon restarts and the state asks for a manual restart', async () => {
  boot();
  await until('start 1', () => starts().length >= 1);
  writeUpdateState(dir, pending());
  await hit(1, '/restart-supervisor');
  const state = await until('the settled state', () => {
    const s = readUpdateState(dir);
    return s && !s.pending ? s : null;
  });
  assert.deepEqual([state.result, state.manualRestart], ['updated', true]);
  assert.deepEqual(starts(), ['ok', 'ok']);
  // a new supervisor is that manual restart
  sup?.stop();
  await sup?.done;
  boot();
  await until('the flag to be cleared', () => readUpdateState(dir)?.manualRestart !== true);
  assert.equal(readUpdateState(dir)?.result, 'updated');
});

test('a daemon that asks for a restart and then does not exit is killed after the grace, and the next one starts', async () => {
  boot({ killGraceMs: 100 });
  await hit(1, '/restart-stuck');
  await hit(2, '/healthz');
  assert.deepEqual(starts(), ['ok', 'ok']);
  // it was a restart that was asked for, not a crash
  assert.doesNotMatch(logs.join('\n'), /exited unexpectedly/);
});

test('stop passes on the signal it got: SIGINT (stop for good) stays SIGINT, SIGTERM (detach) stays SIGTERM', async () => {
  const signals = () => readFileSync(join(dir, 'signals'), 'utf8').trim().split('\n');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    rmSync(join(dir, 'starts'), { force: true });
    rmSync(join(dir, 'signals'), { force: true });
    const s = boot();
    await hit(1, '/healthz');
    s.stop(signal);
    assert.equal(await s.done, 0);
    assert.deepEqual(signals(), [signal]);
    assert.deepEqual(starts(), ['ok']);
    assert.doesNotMatch(logs.join('\n'), /exited unexpectedly/);
  }
  const s = boot();
  await hit(2, '/healthz');
  s.stop();
  await s.done;
  assert.deepEqual(signals(), ['SIGTERM', 'SIGTERM']);
});

test('stop kills a daemon that ignores SIGTERM after the grace', async () => {
  setMode('deaf');
  const s = boot({ killGraceMs: 100 });
  await hit(1, '/healthz');
  s.stop();
  assert.equal(await s.done, 0);
  assert.deepEqual(starts(), ['deaf']);
});

test('a daemon command that cannot be started ends the supervisor with 127', async () => {
  const s = boot({ child: { cmd: join(dir, 'no-such-command'), args: [] } });
  assert.equal(await s.done, 127);
  assert.match(logs.join('\n'), /could not start the daemon: .*ENOENT/);
});

test('stop during the backoff after a crash ends the supervisor without another start', async () => {
  const s = boot({ backoffMs: () => 60_000 });
  await hit(1, '/crash');
  await until('the backoff', () => logs.some((line) => /starting it again in 60000 ms/.test(line)));
  s.stop();
  assert.equal(await s.done, 0);
  assert.deepEqual(starts(), ['ok']);
});

test('a rollback of a daemon that runs from the build output compiles the old sources again, after the reinstall', async () => {
  writeUpdateState(dir, pending({ lockChanged: true, rebuild: true }));
  setMode('broken');
  const timeouts: Array<[string, number | undefined]> = [];
  const run: Run = async (cmd, args, o) => {
    timeouts.push([[cmd, ...args].join(' '), o?.timeoutMs]);
    // only the compiled old code starts again
    if (args.includes('build')) setMode('ok');
    return { code: 0, stdout: '', stderr: '' };
  };
  boot({ run });
  const state = await until('the settled state', () => {
    const s = readUpdateState(dir);
    return s && !s.pending ? s : null;
  });
  assert.equal(state.result, 'rolled_back');
  assert.deepEqual(timeouts, [
    ['git update-index -q --refresh', undefined],
    [`git reset --keep ${FROM}`, undefined],
    ['npm ci', NPM_CI_TIMEOUT_MS],
    ['npm run build', BUILD_TIMEOUT_MS],
  ]);
  await healthyDaemon();
});

test('a rebuild that fails during a rollback is reported as a failed rollback', async () => {
  writeUpdateState(dir, pending({ rebuild: true }));
  setMode('broken');
  const { run, calls } = recorder((line) => (line === 'npm run build' ? 2 : 0));
  const s = boot({ run });
  const state = await until('the settled state', () => {
    const now = readUpdateState(dir);
    return now && !now.pending ? now : null;
  });
  assert.equal(state.result, 'rollback_failed');
  assert.match(state.error ?? '', /npm run build for the previous version failed: npm said no/);
  assert.deepEqual(calls, ['git update-index -q --refresh', `git reset --keep ${FROM}`, 'npm run build']);
  s.stop();
  await s.done;
});

test('a rollback gives npm ci its own, longer deadline', async () => {
  writeUpdateState(dir, pending({ lockChanged: true }));
  setMode('broken');
  const timeouts: Array<[string, number | undefined]> = [];
  const run: Run = async (cmd, _args, o) => {
    timeouts.push([cmd, o?.timeoutMs]);
    setMode('ok');
    return { code: 0, stdout: '', stderr: '' };
  };
  boot({ run });
  await until('the settled state', () => readUpdateState(dir)?.pending === false);
  assert.deepEqual(timeouts, [
    ['git', undefined],
    ['git', undefined],
    ['npm', NPM_CI_TIMEOUT_MS],
  ]);
});

test('readUpdateState: a missing or broken file is no state', () => {
  assert.equal(readUpdateState(dir), null);
  writeFileSync(join(dir, 'update-state.json'), '{"from": 1');
  assert.equal(readUpdateState(dir), null);
  writeFileSync(join(dir, 'update-state.json'), JSON.stringify({ from: FROM, to: TO, result: 'nonsense' }));
  assert.deepEqual({ ...readUpdateState(dir), at: undefined }, { from: FROM, to: TO, lockChanged: false, pending: false, at: undefined });
  // `rebuild` is kept only when it is a real true
  writeFileSync(join(dir, 'update-state.json'), JSON.stringify({ from: FROM, to: TO, rebuild: 'yes' }));
  assert.equal(readUpdateState(dir)?.rebuild, undefined);
  writeUpdateState(dir, pending({ rebuild: true }));
  assert.equal(readUpdateState(dir)?.rebuild, true);
});

test('the desktop app opens once per login: not again when the daemon restarts or a new supervisor follows an update', async () => {
  const { forgetDesktopOpened, openDesktopAtLogin } = await import('../src/lib/desktop.ts');
  let opened = 0;
  let readies = 0;
  const onReady = () => {
    readies++;
    openDesktopAtLogin({ home: dir, atLogin: true, openDesktop: true, launch: () => opened++ });
  };
  const s = boot({ onReady });
  await hit(1, '/restart');
  await until('the second ready', () => readies === 2);
  assert.equal(opened, 1);
  // the supervisor that launchd starts after an update finds the marker
  s.stop();
  await s.done;
  const next = boot({ onReady });
  await until('the third ready', () => readies === 3);
  assert.equal(opened, 1);
  // a logout stops it by signal, which forgets the marker
  forgetDesktopOpened(dir);
  next.stop();
  await next.done;
  boot({ onReady });
  await until('the fourth ready', () => readies === 4);
  assert.equal(opened, 2);
});
