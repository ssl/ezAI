// The other tests run the sources, so only this one notices an import or a path that breaks in the build output.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { PACKAGE_ROOT } from '../src/lib/package.ts';
import { execRun } from '../src/lib/run.ts';
import { fakeEngines } from './fakes/index.ts';
import { connect, killSessionHosts, must, partText, sessionHostPids, type TestClient } from './helpers.ts';

// inside the package, so the build output finds package.json and node_modules, and away from the real daemon/dist
const CACHE = join(PACKAGE_ROOT, 'node_modules', '.cache');
mkdirSync(CACHE, { recursive: true });
// resolved, as the paths the daemon starts its hosts with are (node_modules may be a link)
const OUT = realpathSync(mkdtempSync(join(CACHE, 'ezai-built-')));
const CLI = join(OUT, 'daemon', 'src', 'cli.js');
const home = mkdtempSync(join(tmpdir(), 'ezai-built-'));
let daemon: ChildProcess | undefined;
let client: TestClient | undefined;

before(async () => {
  const tsc = join(PACKAGE_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  const build = await execRun(process.execPath, [tsc, '-p', 'daemon/tsconfig.build.json', '--outDir', OUT], { cwd: PACKAGE_ROOT });
  assert.equal(build.code, 0, build.stdout + build.stderr);
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      // the daemon asks the system for a free port and says which one it got
      port: 0,
      ollamaUrl: 'http://127.0.0.1:1',
      fileRoots: [home],
      profiles: [{ id: 'gpt', label: 'GPT', type: 'chatgpt', color: 1, linked: true }],
    }),
  );
  // only for the stand-in executables it puts in the environment: the compiled daemon knows no fakes
  fakeEngines();
});
after(() => {
  client?.close();
  daemon?.kill('SIGKILL');
  killSessionHosts(home);
  rmSync(OUT, { recursive: true, force: true });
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

/** Starts the compiled CLI as `ezai start --foreground` on the home of this file and signs in. */
async function start(): Promise<{ proc: ChildProcess; exited: Promise<number | null>; c: TestClient }> {
  const proc = spawn(process.execPath, [CLI, 'start', '--foreground'], {
    env: { ...process.env, EZAI_HOME: home, EZAI_SECRETS: 'file' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  daemon = proc;
  const exited = new Promise<number | null>((resolve) => proc.on('close', (code) => resolve(code)));
  let said = '';
  proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    said += chunk;
  });
  const port = Number(
    (await until('the compiled daemon to listen', () => /^ezAI is running on http:\/\/127\.0\.0\.1:(\d+)$/m.exec(said)))[1],
  );
  const c = await connect({ wsUrl: `ws://127.0.0.1:${port}/ws`, token: readFileSync(join(home, 'token'), 'utf8').trim() });
  client = c;
  return { proc, exited, c };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function statusInDb(sid: string): unknown {
  const db = new DatabaseSync(join(home, 'ezai.db'), { readOnly: true });
  try {
    return db.prepare('SELECT status FROM sessions WHERE id = ?').get(sid)?.status;
  } finally {
    db.close();
  }
}

test('the compiled CLI runs a session in a session host started from the build output; SIGTERM leaves its turn to the next daemon, Ctrl-C ends it for good', {
  timeout: 120_000,
}, async () => {
  const first = await start();
  const create = (c: TestClient, prompt: string) => c.request('sessions.create', { kind: 'code', profileId: 'gpt', cwd: home, prompt });
  const s = await create(first.c, 'hello');
  await until('the answer', async () => (await first.c.request('sessions.get', { id: s.id })).session.status === 'idle');
  const got = await first.c.request('sessions.get', { id: s.id });
  assert.equal(got.messages.at(-1)?.parts.map(partText).join(''), 'Codex: hello');
  const [pid] = sessionHostPids(home);
  const command = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(must(pid, 'a session host'))], { encoding: 'utf8' });
  assert.ok(command.includes(join(OUT, 'daemon', 'src', 'host', 'main.js')), command);

  // SIGTERM is what launchd and systemd send, also to restart the service: the turn goes on in its host
  const kept = await create(first.c, '[slow] a turn that is running when the service restarts');
  await first.c.waitEvent('session.delta', (e) => e.sid === kept.id);
  const keptHosts = sessionHostPids(home);
  first.c.close();
  first.proc.kill('SIGTERM');
  assert.equal(await first.exited, 0);
  assert.ok(keptHosts.every(alive), 'the session hosts outlive the daemon');
  const second = await start();
  await until(
    'the turn to end under the next daemon',
    async () => (await second.c.request('sessions.get', { id: kept.id })).session.status === 'idle',
  );

  // Ctrl-C stops for good: the running turn ends with the daemon and its host
  const slow = await create(second.c, '[slow] a turn that is running when the daemon stops');
  await second.c.waitEvent('session.delta', (e) => e.sid === slow.id);
  const hosts = sessionHostPids(home);
  second.c.close();
  second.proc.kill('SIGINT');
  assert.equal(await second.exited, 0);
  await until('the session hosts to be gone', () => hosts.every((p) => !alive(p)));
  assert.equal(statusInDb(slow.id), 'idle');
  assert.deepEqual(sessionHostPids(home), []);

  // the next daemon does not take the turn up again
  const third = await start();
  const after = await third.c.request('sessions.get', { id: slow.id });
  assert.equal(after.session.status, 'idle');
  assert.deepEqual(
    after.messages.map((m) => m.role).filter((role) => role !== 'assistant'),
    ['user'],
  );
  assert.deepEqual(sessionHostPids(home), []);
  third.c.close();
  third.proc.kill('SIGINT');
  assert.equal(await third.exited, 0);
});
