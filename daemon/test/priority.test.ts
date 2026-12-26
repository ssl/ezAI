import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { getPriority } from 'node:os';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { yielding, yieldPid } from '../src/lib/priority.ts';

test('the program keeps its arguments and the pid it was started with', async () => {
  const run = yielding(process.execPath, ['-e', 'console.log(process.pid, ...process.argv.slice(1))', 'a b']);
  const child = spawn(run.cmd, run.args, { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => {
    out += d;
  });
  await once(child, 'close');
  assert.equal(out.trim(), `${child.pid} a b`);
});

test('macOS: it runs below what the user works in', { skip: process.platform !== 'darwin' }, async () => {
  const run = yielding(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)']);
  const child = spawn(run.cmd, run.args, { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await once(child.stdout, 'data');
    const { stdout } = await promisify(execFile)('ps', ['-o', 'pri=', '-p', String(child.pid)]);
    assert.ok(Number(stdout) <= 20, stdout);
  } finally {
    child.kill('SIGKILL');
  }
});

test('elsewhere the command is left alone and the process gets a nice value', { skip: process.platform === 'win32' }, async () => {
  assert.deepEqual(yielding('node', ['x'], 'linux'), { cmd: 'node', args: ['x'] });
  const child = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await once(child.stdout, 'data');
    yieldPid(child.pid, 'linux');
    assert.equal(getPriority(child.pid), Math.max(5, getPriority()));
  } finally {
    child.kill('SIGKILL');
  }
  yieldPid(undefined, 'linux');
});
