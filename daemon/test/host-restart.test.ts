// Sessions across a daemon restart: a turn in a session host is picked up exactly once; a turn whose host or daemon died is continued.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SessionMessage } from '../../protocol/index.ts';
import { hostSocketDirs, hostSocketPath } from '../src/modules/sessions/hosts.ts';
import {
  connect,
  isToolResult,
  isToolUse,
  killSessionHosts,
  must,
  partText,
  record,
  startTestDaemon,
  type TestClient,
  type TestDaemon,
  useFakeEngines,
} from './helpers.ts';

useFakeEngines({ chat: true });

const OLD_HOST = fileURLToPath(new URL('./fakes/old-host.ts', import.meta.url));
const DAEMON_CHILD = fileURLToPath(new URL('./fakes/daemon-child.ts', import.meta.url));
const NOTE = /^⚠ /;

let td: TestDaemon | undefined;
let c: TestClient | undefined;
const children: ChildProcess[] = [];
const homes: string[] = [];

/** Starts the daemon of this test: a new one, or (with `home`) the next one on the home of the one before. */
async function boot(opts: { home?: string; hosts?: boolean; rev?: string } = {}): Promise<{ td: TestDaemon; c: TestClient }> {
  const d = await startTestDaemon(
    (cfg) => {
      if (!opts.home) cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/test1' });
    },
    { home: opts.home, sessionHosts: opts.hosts ?? true, rev: opts.rev },
  );
  td = d;
  homes.push(d.home);
  if (!opts.home) await d.app.secrets.set('keychain:ezai/test1', 'dummy');
  const client = await connect(d);
  c = client;
  return { td: d, c: client };
}

/** Stops the daemon as before a restart; its session hosts go on. */
async function detach(): Promise<string> {
  const d = must(td, 'a running daemon');
  c?.close();
  await d.stop('detach');
  td = undefined;
  c = undefined;
  return d.home;
}

afterEach(async () => {
  c?.close();
  c = undefined;
  const d = td;
  td = undefined;
  await d?.stop().catch(() => {});
  for (const child of children.splice(0)) child.kill('SIGKILL');
});
// the hosts are detached processes: none may outlive this file, also not after a failed test
after(() => killSessionHosts(...homes));

async function until<T>(what: string, probe: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await probe();
    if (found !== null && found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const client = () => must(c, 'a client');
const detail = (sid: string) => client().request('sessions.get', { id: sid });
// sessions.list: every sessions.get during a message sends its text so far again, which would muddle the streams these tests check
const idle = (sid: string) =>
  until(`session ${sid} to be idle`, async () => (await client().request('sessions.list')).find((x) => x.id === sid)?.status === 'idle');
const code = (prompt: string) => client().request('sessions.create', { kind: 'code', profileId: 'a', cwd: must(td).home, prompt });
const firstDelta = (sid: string) => client().waitEvent('session.delta', (e) => e.sid === sid);
const roles = (messages: SessionMessage[]) => messages.map((m) => m.role);
const text = (m: SessionMessage | undefined) => (m?.parts ?? []).map(partText).join('');

function hostPid(sid: string): number | null {
  const row = must(td).app.db.prepare('SELECT pid FROM session_hosts WHERE session_id = ?').get(sid);
  return row ? Number(row.pid) : null;
}
function count(sql: string, ...args: string[]): number {
  return Number(
    must(td)
      .app.db.prepare(sql)
      .get(...args)?.n,
  );
}
const usageRows = (sid: string) => count('SELECT COUNT(*) AS n FROM usage WHERE session_id = ?', sid);
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const dead = (pid: number) => until(`process ${pid} to be gone`, () => !alive(pid));

/** What every finished turn of these tests has to look like, however many daemons it took. */
async function assertOneAnswer(sid: string, answer: string): Promise<SessionMessage[]> {
  const d = await detail(sid);
  assert.equal(d.session.status, 'idle');
  assert.deepEqual(roles(d.messages), ['user', 'assistant']);
  assert.equal(text(d.messages[1]), answer);
  assert.equal(new Set(d.messages.map((m) => m.id)).size, d.messages.length);
  assert.equal(usageRows(sid), 1);
  return d.messages;
}

test('a turn in a session host goes on while the daemon restarts: one answer, one usage row, a stream without a hole', async () => {
  const first = await boot();
  const s = await code('[long] hello');
  await firstDelta(s.id);
  const pid = must(hostPid(s.id), 'a session host');
  const home = await detach();
  assert.ok(alive(pid), 'the host outlives the daemon');

  const second = await boot({ home });
  assert.equal(hostPid(s.id), pid, 'the same host is picked up');
  const mid = await detail(s.id);
  assert.equal(mid.session.status, 'running');
  assert.deepEqual(roles(mid.messages), ['user']);
  await idle(s.id);
  const messages = await assertOneAnswer(s.id, 'Echo: [long] hello');

  // the client that came after the restart: what was said before it connected in one piece, then the rest, each once
  const answer = must(messages[1]);
  const said = second.c.eventsOf('session.message', (e) => e.sid === s.id);
  assert.deepEqual(
    said.map((e) => e.message.id),
    [answer.id],
  );
  const stream = second.c.eventsOf('session.delta', (e) => e.sid === s.id);
  assert.ok(stream.every((e) => e.messageId === answer.id));
  assert.equal(stream.map((e) => e.text).join(''), 'Echo: [long] hello');
  assert.ok(first.c.eventsOf('session.message', (e) => e.sid === s.id && e.message.role === 'assistant').length === 0);
});

test('an approval that waits while the daemon restarts is asked again and decided once', async () => {
  await boot();
  const s = await code('[tool] run it');
  await client().waitEvent('session.approval', (e) => e.sid === s.id);
  const home = await detach();

  await boot({ home });
  const waiting = await until('the approval to be asked again', async () => {
    const d = await detail(s.id);
    return d.pendingApprovals.length === 1 && d.session.status === 'waiting_approval' ? d : null;
  });
  await client().request('sessions.approve', { id: s.id, aid: must(waiting.pendingApprovals[0]).aid, allow: true });
  await idle(s.id);
  const d = await detail(s.id);
  const parts = d.messages.flatMap((m) => m.parts);
  assert.equal(parts.filter(isToolUse).length, 1);
  assert.deepEqual(
    parts.filter(isToolResult).map((p) => p.content),
    ['hi'],
  );
  assert.equal(text(d.messages.at(-1)), 'Done.');
  assert.equal(new Set(d.messages.map((m) => m.id)).size, d.messages.length);
  assert.equal(usageRows(s.id), 1);
  assert.deepEqual(d.pendingApprovals, []);
});

test('a daemon that is killed without warning: the next one picks up the turn its host kept running', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ezai-test-'));
  homes.push(home);
  const child = spawn(process.execPath, [DAEMON_CHILD], {
    env: { ...process.env, EZAI_HOME: home, EZAI_SECRETS: 'file' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  children.push(child);
  const where = await new Promise<{ wsUrl: string; token: string }>((resolve, reject) => {
    child.once('message', (m) => {
      const said = record(m);
      resolve({ wsUrl: String(said.wsUrl), token: String(said.token) });
    });
    child.once('exit', (exitCode) => reject(new Error(`the daemon exited with ${exitCode} before it listened`)));
  });
  const outside = await connect(where);
  // a closed connection rejects the promise of connect again, long after it resolved
  outside.ws.on('error', () => {});
  const s = await outside.request('sessions.create', { kind: 'code', profileId: 'a', cwd: home, prompt: '[long] hello' });
  await outside.waitEvent('session.delta', (e) => e.sid === s.id);
  const gone = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await gone;

  await boot({ home });
  assert.equal((await detail(s.id)).session.status, 'running');
  await idle(s.id);
  await assertOneAnswer(s.id, 'Echo: [long] hello');
});

test('a daemon that is stopped for good ends the turn and its host; the next daemon does not continue it', async () => {
  await boot();
  const s = await code('[long] hello');
  await firstDelta(s.id);
  const pid = must(hostPid(s.id));
  const d = must(td);
  client().close();
  await d.stop('stop', true);
  td = undefined;
  c = undefined;
  // a stop as SIGTERM causes it (launchd, Ctrl-C): nothing of the session runs on without a daemon
  assert.equal(alive(pid), false);

  await boot({ home: d.home });
  const after = await detail(s.id);
  assert.equal(after.session.status, 'idle');
  assert.equal(hostPid(s.id), null);
  // no note and no second attempt: the turn was ended, not cut off
  assert.deepEqual(
    roles(after.messages).filter((r) => r !== 'assistant'),
    ['user'],
  );
  assert.ok(!after.messages.some((m) => /Echo: \[long\] hello/.test(text(m))));
  assert.equal(usageRows(s.id), 0);

  // and the session takes the next message in a new host
  await client().request('sessions.send', { id: s.id, prompt: 'again' });
  await until('the answer', async () => text((await detail(s.id)).messages.at(-1)) === 'Echo: again');
  await idle(s.id);
});

test('a session host that is killed in the middle of a turn: a note, and the turn is run again on the same provider session', async () => {
  await boot();
  const s = await code('[long] hello');
  await firstDelta(s.id);
  const sdk = () => must(td).app.db.prepare('SELECT sdk_session_id AS id FROM sessions WHERE id = ?').get(s.id)?.id;
  const before = sdk();
  assert.ok(before);
  const pid = must(hostPid(s.id));
  process.kill(pid, 'SIGKILL');
  const note = await client().waitEvent('session.message', (e) => e.sid === s.id && e.message.role === 'system');
  assert.match(text(note.message), NOTE);
  await until('a new host', () => {
    const now = hostPid(s.id);
    return now !== null && now !== pid;
  });
  await idle(s.id);
  const d = await detail(s.id);
  assert.deepEqual(roles(d.messages), ['user', 'system', 'assistant']);
  assert.equal(text(d.messages[2]), 'Echo: [long] hello');
  assert.equal(sdk(), before);
  assert.equal(usageRows(s.id), 1);
});

test('a turn that is interrupted again while it is resumed is not resumed a second time', async () => {
  await boot();
  const s = await code('[long] hello');
  await firstDelta(s.id);
  const pid = must(hostPid(s.id));
  process.kill(pid, 'SIGKILL');
  const again = await until('the host of the resumed turn', () => {
    const now = hostPid(s.id);
    return now !== null && now !== pid ? now : null;
  });
  await firstDelta(s.id);
  process.kill(again, 'SIGKILL');
  await idle(s.id);
  const d = await detail(s.id);
  assert.deepEqual(roles(d.messages), ['user', 'system', 'system']);
  assert.notEqual(text(d.messages[1]), text(d.messages[2]));
  assert.match(text(d.messages[2]), NOTE);

  // the session is not lost: the next message is answered as any other
  await client().request('sessions.send', { id: s.id, prompt: 'still there?' });
  await until('the answer', async () => (await detail(s.id)).messages.length === 5);
  await idle(s.id);
  assert.equal(text((await detail(s.id)).messages[4]), 'Echo: still there?');
});

test('a session host of another protocol version is stopped; the turn it had open is noted and continued', async () => {
  await boot();
  const s = await code('hello');
  await idle(s.id);
  const real = must(hostPid(s.id));
  const home = await detach();
  process.kill(real, 'SIGKILL');

  // in its place: a host that only knows the first layer of the protocol and says it is in the middle of a turn
  const socket = join(home, 'hosts', 'old.sock');
  const old = spawn(process.execPath, [OLD_HOST, '--socket', socket], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], detached: true });
  children.push(old);
  await new Promise((r) => old.once('message', r));
  old.disconnect();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(home, 'ezai.db'));
  db.prepare("UPDATE session_hosts SET pid = ?, socket = ?, host_id = 'old-host', proto = 0, turn_open = 1 WHERE session_id = ?").run(
    must(old.pid),
    socket,
    s.id,
  );
  db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(s.id);
  db.close();

  await boot({ home });
  await dead(must(old.pid));
  await until('the continued turn', async () => (await detail(s.id)).messages.length === 4);
  await idle(s.id);
  const d = await detail(s.id);
  assert.deepEqual(roles(d.messages), ['user', 'assistant', 'system', 'assistant']);
  assert.match(text(d.messages[2]), NOTE);
  assert.match(text(d.messages[3]), /Continue where you left off/);
  assert.notEqual(hostPid(s.id), old.pid);
});

test('without session hosts: turns that a restart cut off, of a code session and of a chat, are noted and run again', async () => {
  await boot({ hosts: false });
  const coded = await code('[slow] code');
  const chat = await client().request('sessions.create', { kind: 'chat', profileId: 'local', model: 'm', prompt: '[slow] chat' });
  await firstDelta(coded.id);
  await firstDelta(chat.id);
  const home = await detach();

  await boot({ home, hosts: false });
  for (const [sid, prompt] of [
    [coded.id, '[slow] code'],
    [chat.id, '[slow] chat'],
  ] as const) {
    await until('the answer', async () => (await detail(sid)).messages.length === 3);
    await idle(sid);
    const d = await detail(sid);
    assert.deepEqual(roles(d.messages), ['user', 'system', 'assistant']);
    assert.match(text(d.messages[1]), NOTE);
    assert.equal(text(d.messages[2]), `Echo: ${prompt}`);
  }
  assert.equal(count('SELECT COUNT(*) AS n FROM session_hosts'), 0);
});

test('session hosts switched off at the next start: the host is stopped and its turn continues inside the daemon', async () => {
  await boot();
  const s = await code('[long] hello');
  await firstDelta(s.id);
  const pid = must(hostPid(s.id));
  const home = await detach();

  await boot({ home, hosts: false });
  await dead(pid);
  await until('the answer', async () => (await detail(s.id)).messages.length === 3);
  await idle(s.id);
  const d = await detail(s.id);
  assert.deepEqual(roles(d.messages), ['user', 'system', 'assistant']);
  assert.equal(text(d.messages[2]), 'Echo: [long] hello');
  assert.equal(hostPid(s.id), null);
});

test('a host of an older version finishes its turn and is replaced when the session is idle', async () => {
  await boot({ rev: 'a'.repeat(40) });
  const s = await code('[long] one');
  await firstDelta(s.id);
  const pid = must(hostPid(s.id));
  const home = await detach();

  await boot({ home, rev: 'b'.repeat(40) });
  await idle(s.id);
  await assertOneAnswer(s.id, 'Echo: [long] one');
  assert.equal(hostPid(s.id), pid, 'not replaced while it worked');
  assert.ok(alive(pid));

  await client().request('sessions.send', { id: s.id, prompt: 'two' });
  await until('the second answer', async () => (await detail(s.id)).messages.length === 4);
  await idle(s.id);
  const now = must(hostPid(s.id));
  assert.notEqual(now, pid);
  await dead(pid);
  assert.equal(must(td).app.db.prepare('SELECT rev FROM session_hosts WHERE session_id = ?').get(s.id)?.rev, 'b'.repeat(40));
  assert.equal(text((await detail(s.id)).messages[3]), 'Echo: two');
});

test('a host that dies just as a message arrives: another host takes the message, nothing is noted', async () => {
  await boot();
  const s = await code('one');
  await idle(s.id);
  const pid = must(hostPid(s.id));
  process.kill(pid, 'SIGKILL');
  await client().request('sessions.send', { id: s.id, prompt: 'two' });
  await until('the second answer', async () => (await detail(s.id)).messages.length === 4);
  await idle(s.id);
  const d = await detail(s.id);
  assert.deepEqual(roles(d.messages), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(text(d.messages[3]), 'Echo: two');
  assert.notEqual(hostPid(s.id), pid);
});

test('a host that left when it had nothing to do is started again for the next message', async () => {
  process.env.EZAI_TEST_HOST_IDLE_MS = '150';
  try {
    await boot();
    const s = await code('one');
    await idle(s.id);
    const pid = must(hostPid(s.id));
    // a host stays for as long as its engine has a process; without one it has nothing left to do
    await client().request('sessions.close', { id: s.id });
    await dead(pid);
    await until('the host to be forgotten', () => hostPid(s.id) === null);
    await client().request('sessions.send', { id: s.id, prompt: 'two' });
    await until('the second answer', async () => (await detail(s.id)).messages.length === 4);
    await idle(s.id);
    assert.deepEqual(roles((await detail(s.id)).messages), ['user', 'assistant', 'user', 'assistant']);
  } finally {
    delete process.env.EZAI_TEST_HOST_IDLE_MS;
  }
});

test('a host that crashed while the daemon was away: what it left in its spill file is taken in, then the turn is continued', async () => {
  await boot();
  const s = await code('[crash] hello');
  await firstDelta(s.id);
  const pid = must(hostPid(s.id));
  const home = await detach();
  await dead(pid);
  const spills = hostSocketDirs(home)
    .flatMap((dir) => (existsSync(dir) ? readdirSync(dir) : []))
    .filter((n) => n.endsWith('.outbox.ndjson'));
  assert.equal(spills.length, 1, 'the host wrote what the daemon had not taken');

  await boot({ home });
  await until('the continued turn', async () => (await detail(s.id)).messages.length === 4);
  await idle(s.id);
  const d = await detail(s.id);
  assert.deepEqual(roles(d.messages), ['user', 'assistant', 'system', 'assistant']);
  assert.deepEqual(
    must(d.messages[1])
      .parts.filter(isToolUse)
      .map((p) => record(p.input).command),
    ['last words'],
  );
  assert.match(text(d.messages[2]), NOTE);
  assert.match(text(d.messages[3]), /Continue where you left off/);
  assert.deepEqual(
    hostSocketDirs(home)
      .flatMap((dir) => (existsSync(dir) ? readdirSync(dir) : []))
      .filter((n) => n.includes('.outbox.')),
    [],
  );
});

test('a host that crashes under a running daemon: the turn is noted and continued', async () => {
  await boot();
  const s = await code('[crash] hello');
  await until('the continued turn', async () => (await detail(s.id)).messages.length === 4);
  await idle(s.id);
  const d = await detail(s.id);
  assert.deepEqual(roles(d.messages), ['user', 'assistant', 'system', 'assistant']);
  assert.equal(must(d.messages[1]).parts.filter(isToolUse).length, 1);
  assert.match(text(d.messages[3]), /Continue where you left off/);
});

test('a task whose session outlives the restart is followed to its end; one whose session did not is recorded as interrupted', async () => {
  await boot();
  const home0 = must(td).home;
  const kept = await client().request('tasks.start', { profileId: 'a', cwd: home0, prompt: '[long] task', permissionMode: 'bypass' });
  const sid = await until('the session of the task', async () => (await client().request('tasks.get', { id: kept.id })).sessionId);
  await firstDelta(sid);
  const home = await detach();

  await boot({ home });
  assert.equal((await client().request('tasks.get', { id: kept.id })).status, 'running');
  const done = await until('the task to end', async () => {
    const t = await client().request('tasks.get', { id: kept.id });
    return t.status === 'running' ? null : t;
  });
  assert.equal(done.status, 'done');
  await assertOneAnswer(sid, 'Echo: [long] task');

  // a daemon that stopped for good ended the turn; the task was left 'running' and nothing works on it any more
  const lost = await client().request('tasks.start', { profileId: 'a', cwd: home0, prompt: '[long] lost', permissionMode: 'bypass' });
  const lostSid = await until('the session of the task', async () => (await client().request('tasks.get', { id: lost.id })).sessionId);
  await firstDelta(lostSid);
  const pid = must(hostPid(lostSid));
  await detach();
  process.kill(pid, 'SIGKILL');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(home, 'ezai.db'));
  db.prepare('DELETE FROM session_hosts WHERE session_id = ?').run(lostSid);
  db.prepare("UPDATE sessions SET status = 'idle' WHERE id = ?").run(lostSid);
  db.close();
  await boot({ home });
  const t = await client().request('tasks.get', { id: lost.id });
  assert.deepEqual([t.status, t.summary], ['error', 'interrupted by daemon restart']);
});

test('a task whose session is gone at the next start is recorded as interrupted; the daemon starts all the same', async () => {
  await boot();
  const task = await client().request('tasks.start', {
    profileId: 'a',
    cwd: must(td).home,
    prompt: '[long] task',
    permissionMode: 'bypass',
  });
  const sid = await until('the session of the task', async () => (await client().request('tasks.get', { id: task.id })).sessionId);
  await firstDelta(sid);
  const pid = must(hostPid(sid));
  const home = await detach();
  process.kill(pid, 'SIGKILL');
  // as after a daemon that died between deleting the session and closing its task
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(home, 'ezai.db'));
  db.prepare('DELETE FROM session_hosts WHERE session_id = ?').run(sid);
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
  db.close();
  await boot({ home });
  const t = await client().request('tasks.get', { id: task.id });
  assert.deepEqual([t.status, t.summary], ['error', 'interrupted by daemon restart']);
});

test('an agent job whose task outlives the restart ends up for review with the answer', async () => {
  await boot();
  const agent = await client().request('agents.create', { name: 'Worker', profileId: 'a', cwd: must(td).home });
  const job = await client().request('agents.jobCreate', { agentId: agent.id, title: '[long] job' });
  const jobNow = async () => must((await client().request('agents.jobs', { agentId: agent.id })).find((j) => j.id === job.id));
  await until('the job to run', async () => (await jobNow()).status === 'running');
  await client().waitEvent('session.delta');
  const home = await detach();

  await boot({ home });
  assert.equal((await jobNow()).status, 'running');
  const done = await until('the job to end', async () => {
    const j = await jobNow();
    return j.status === 'running' ? null : j;
  });
  assert.equal(done.status, 'review');
  assert.match(done.result ?? '', /^Echo: /);
});

test('the next daemon clears away sockets and spill files that belong to no host it knows', async () => {
  await boot();
  const home = await detach();
  const dir = join(home, 'hosts');
  mkdirSync(dir, { recursive: true });
  for (const name of ['0123456789-dead.sock', '0123456789-dead.outbox.ndjson', '0123456789-dead.outbox.ndjson.tmp'])
    writeFileSync(join(dir, name), '');
  await boot({ home });
  assert.deepEqual(readdirSync(dir), []);
});

test('the socket of a host fits in a unix socket path, also under a home with a long path', () => {
  const tmp = '/var/folders/zz/abcdefghijklmnopqrstuvwxyz0123/T';
  const near = hostSocketPath('/Users/me/.ezai', 'session-1', 'tok123', tmp);
  assert.ok(near.startsWith('/Users/me/.ezai/hosts/'));
  const long = `/Users/me/${'deep/'.repeat(20)}.ezai`;
  const far = hostSocketPath(long, 'session-1', 'tok123', tmp);
  assert.ok(Buffer.byteLength(far) <= 103, far);
  assert.ok(far.startsWith(tmp) || far.startsWith('/tmp/'));
  assert.equal(far, hostSocketPath(long, 'session-1', 'tok123', tmp), 'the same every time');
  assert.notEqual(far, hostSocketPath(long, 'session-2', 'tok123', tmp));
  assert.notEqual(far, hostSocketPath(`${long}2`, 'session-1', 'tok123', tmp), 'two homes do not share a folder');
});
