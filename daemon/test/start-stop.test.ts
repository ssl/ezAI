// `ezai start` as a user or a service manager runs it, with its supervisor: which signal stops it how, and `ezai stop`.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fakeEngines } from './fakes/index.ts';
import { connect, killSessionHosts, sessionHostPids, type TestClient } from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'ezai-start-stop-'));
// never the real service files or launchd: `ezai stop` reads them
const env = () => ({
  ...process.env,
  EZAI_HOME: home,
  EZAI_SECRETS: 'file',
  EZAI_LAUNCHD_DIR: join(home, 'LaunchAgents'),
  EZAI_SYSTEMD_DIR: join(home, 'systemd'),
  EZAI_LAUNCHD_DRYRUN: '1',
});
const started: ChildProcess[] = [];
const clients: TestClient[] = [];

before(() => {
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      port: 0,
      ollamaUrl: 'http://127.0.0.1:1',
      fileRoots: [home],
      profiles: [{ id: 'gpt', label: 'GPT', type: 'chatgpt', color: 1, linked: true }],
    }),
  );
  fakeEngines();
});
after(() => {
  for (const c of clients) c.close();
  for (const p of started) p.kill('SIGKILL');
  killSessionHosts(home);
});

async function until<T>(what: string, probe: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await probe();
    if (found !== null && found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cli(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.stderr.on('data', (d) => {
      err += d;
    });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

/** `ezai start` with its supervisor, signed in, with a turn running in a session host. */
async function startWithTurn(): Promise<{ proc: ChildProcess; exited: Promise<number | null>; hosts: number[] }> {
  const proc = spawn(process.execPath, [CLI, 'start'], { env: env(), stdio: ['ignore', 'pipe', 'inherit'] });
  started.push(proc);
  const exited = new Promise<number | null>((resolve) => proc.on('close', (code) => resolve(code)));
  let said = '';
  proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    said += chunk;
  });
  const port = Number((await until('the daemon to listen', () => /^ezAI is running on http:\/\/127\.0\.0\.1:(\d+)$/m.exec(said)))[1]);
  const c = await connect({ wsUrl: `ws://127.0.0.1:${port}/ws`, token: readFileSync(join(home, 'token'), 'utf8').trim() });
  clients.push(c);
  const s = await c.request('sessions.create', {
    kind: 'code',
    profileId: 'gpt',
    cwd: home,
    prompt: '[long] a turn that runs while ezAI stops',
  });
  await c.waitEvent('session.delta', (e) => e.sid === s.id);
  const hosts = sessionHostPids(home);
  assert.ok(hosts.length > 0 && hosts.every(alive));
  c.close();
  return { proc, exited, hosts };
}

test('ezai start passes the signal on: SIGTERM leaves the turns in their hosts, SIGINT ends them, and so does ezai stop', {
  timeout: 120_000,
}, async () => {
  // a service manager stopping or restarting the service
  const first = await startWithTurn();
  first.proc.kill('SIGTERM');
  assert.equal(await first.exited, 0);
  assert.ok(first.hosts.every(alive), 'the session hosts outlive the daemon');

  // Ctrl-C
  const second = await startWithTurn();
  second.proc.kill('SIGINT');
  assert.equal(await second.exited, 0);
  await until('the session hosts to be gone', () => second.hosts.every((p) => !alive(p)));

  const third = await startWithTurn();
  const lock = JSON.parse(readFileSync(join(home, 'daemon.lock'), 'utf8'));
  assert.equal(lock.supervisor, third.proc.pid);
  const stopped = await cli(['stop']);
  assert.deepEqual([stopped.code, stopped.out.trim()], [0, 'ezAI stopped'], stopped.err);
  // the supervisor is gone by the time the command ends, with the code a service manager does not restart on
  assert.equal(alive(third.proc.pid ?? 0), false);
  assert.equal(await third.exited, 0);
  assert.ok(
    third.hosts.every((p) => !alive(p)),
    'the session hosts ended with the daemon',
  );
  assert.equal(existsSync(join(home, 'daemon.lock')), false);

  assert.deepEqual(await cli(['stop']), { code: 0, out: 'ezAI is not running\n', err: '' });
});

test('ezai stop refuses while a service file from before it would start ezAI again', { timeout: 60_000 }, async () => {
  const proc = spawn(process.execPath, [CLI, 'start', '--foreground'], { env: env(), stdio: ['ignore', 'pipe', 'ignore'] });
  started.push(proc);
  const exited = new Promise<number | null>((resolve) => proc.on('close', (code) => resolve(code)));
  let said = '';
  proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    said += chunk;
  });
  await until('the daemon to listen', () => said.includes('ezAI is running on'));
  mkdirSync(join(home, 'systemd'), { recursive: true });
  writeFileSync(join(home, 'systemd', 'ezai.service'), '[Service]\nRestart=always\n');
  const refused = await cli(['stop']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /ezai\.service starts ezAI again after it stops: turn Startup off and on/);
  assert.equal(alive(proc.pid ?? 0), true);

  writeFileSync(join(home, 'systemd', 'ezai.service'), '[Service]\nRestart=on-failure\n');
  // without a supervisor the daemon itself gets the signal
  assert.equal((await cli(['stop'])).code, 0);
  assert.equal(await exited, 0);
});
