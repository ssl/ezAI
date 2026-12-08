import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execRun, TIMED_OUT } from '../src/lib/run.ts';

const node = (script: string, timeoutMs?: number) =>
  execRun(process.execPath, ['-e', script], timeoutMs === undefined ? {} : { timeoutMs });

test('execRun: the output and the exit code of a command, without rejecting', async () => {
  assert.deepEqual(await node('console.log("out"); console.error("err")'), { code: 0, stdout: 'out\n', stderr: 'err\n' });
  assert.deepEqual(await node('console.error("no"); process.exit(3)'), { code: 3, stdout: '', stderr: 'no\n' });
});

test('execRun: a command that cannot be started is code 127 with the reason', async () => {
  const r = await execRun('/no/such/command', []);
  assert.equal(r.code, 127);
  assert.match(r.stderr, /ENOENT/);
});

test('execRun: a command that hangs is killed at the timeout and reported as failed', { timeout: 8000 }, async () => {
  const started = Date.now();
  // ignores SIGTERM, like a command stuck in a handler; it would end by itself only after the test has failed
  const r = await node('process.on("SIGTERM", () => {}); console.log("started"); setTimeout(() => {}, 20_000)', 500);
  assert.equal(r.code, TIMED_OUT);
  assert.match(r.stderr, /timed out after \d+ s$/);
  assert.ok(Date.now() - started < 5000, 'did not wait for the command to end by itself');
});
