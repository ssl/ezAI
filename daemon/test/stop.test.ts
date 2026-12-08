// A stop that fails or hangs must still end: the supervisor waits for the daemon's exit before it starts the next one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stopThenExit } from '../src/cli.ts';
import { App, type Logger } from '../src/core/app.ts';
import { defaultConfig } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { createSecrets } from '../src/core/secrets.ts';
import { defaultEngines } from '../src/sessions/engines.ts';
import { fakeGit } from './fakes/fake-git.ts';

function app(errors: string[]): App {
  const log: Logger = { info() {}, warn() {}, error: (msg, extra) => errors.push(`${msg} ${JSON.stringify(extra ?? {})}`) };
  return new App(defaultConfig(0), openDb(':memory:'), createSecrets(), log, defaultEngines, { run: fakeGit().run, root: '/checkout' });
}

test('app.stop: a hook that throws or rejects is logged and the other hooks still run', async () => {
  const errors: string[] = [];
  const a = app(errors);
  const ran: string[] = [];
  a.onStop(() => void ran.push('first'));
  a.onStop(async () => {
    throw new Error('rejects');
  });
  a.onStop(() => {
    throw new Error('throws');
  });
  a.onStop((mode) => void ran.push(`last ${mode}`));
  await a.stop('detach');
  assert.deepEqual(ran, ['last detach', 'first']);
  assert.equal(errors.length, 2);
  assert.match(errors.join('\n'), /a stop hook failed.*throws.*a stop hook failed.*rejects/s);
  a.db.close();
});

// the timeout: without the deadline this would wait forever instead of failing
test('app.stop: a hook that never finishes is given up on after its deadline', { timeout: 5000 }, async () => {
  const errors: string[] = [];
  const a = app(errors);
  a.stopHookMs = 20;
  let after = false;
  a.onStop(() => {
    after = true;
  });
  a.onStop(() => new Promise<void>(() => {}));
  await a.stop();
  assert.ok(after);
  assert.match(errors.join('\n'), /did not finish within 20 ms/);
  a.db.close();
});

/** Runs `stopThenExit` with an exit that only records, and waits for the first exit code. */
async function exitCode(stop: () => Promise<void>, deadlineMs = 5000): Promise<{ code: number; log: string[] }> {
  const log: string[] = [];
  const code = await new Promise<number>((resolve) => {
    void stopThenExit(stop, { exit: resolve, deadlineMs, log: (line) => log.push(line) });
  });
  return { code, log };
}

test('stopThenExit: exits with 0 after a clean stop', async () => {
  assert.deepEqual(await exitCode(async () => {}), { code: 0, log: [] });
});

test('stopThenExit: a stop that rejects still exits, with 1', async () => {
  const { code, log } = await exitCode(async () => {
    throw new Error('close failed');
  });
  assert.equal(code, 1);
  assert.deepEqual(log, ['stopping failed: close failed']);
});

test('stopThenExit: a stop that hangs exits at the deadline', async () => {
  const { code, log } = await exitCode(() => new Promise<void>(() => {}), 20);
  assert.equal(code, 1);
  assert.match(log.join('\n'), /longer than 20 ms/);
});
