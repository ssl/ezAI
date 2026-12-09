// A real session host process on the scripted runtime (./fakes/host-main.ts) behind a real unix socket.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HostClient } from '../src/host/client.ts';
import { readSpill } from '../src/host/outbox.ts';
import {
  BROWSER_RESTART_RESULT,
  callResultGuards,
  type DeltaFrame,
  type EvFrame,
  encodeFrame,
  FrameReader,
  type HelloOkFrame,
  HOST_PROTO,
  type HostEvent,
  type HostFrame,
  isDaemonFrame,
  isHostFrame,
  type ReqFrame,
  type ResFrame,
  spillPathFor,
  type WireTurnInput,
} from '../src/host/protocol.ts';
import { fakeEngines } from './fakes/index.ts';

// the hosts take the stand-in executables from this process: a host that is killed could not remove a folder of its own
fakeEngines();

const HOST_MAIN = fileURLToPath(new URL('./fakes/host-main.ts', import.meta.url));
const SID = 'session-1';

interface TestHost {
  child: ChildProcess;
  socket: string;
  spill: string;
  /** Everything the host wrote to stdout and stderr: what would be in its log file. */
  output(): string;
  exited: Promise<number | null>;
}

const pids = new Set<number>();
const dirs: string[] = [];
// a host is made to outlive whoever started it: none may outlive this file
after(() => {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function startHost(env: Record<string, string> = {}): TestHost {
  const dir = mkdtempSync(join(tmpdir(), 'ezh-'));
  dirs.push(dir);
  const socket = join(dir, 'h.sock');
  const child = spawn(process.execPath, [HOST_MAIN, '--sid', SID, '--engine', 'claude-code', '--socket', socket, '--rev', 'rev-test'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  if (child.pid !== undefined) pids.add(child.pid);
  let output = '';
  child.stdout?.setEncoding('utf8').on('data', (d: string) => {
    output += d;
  });
  child.stderr?.setEncoding('utf8').on('data', (d: string) => {
    output += d;
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return { child, socket, spill: spillPathFor(socket), output: () => output, exited };
}

function within<T>(what: string, promise: Promise<T>, ms = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The test's stand-in for the daemon: a HostClient that remembers what it got. */
class Peer {
  client: HostClient;
  evs: EvFrame[] = [];
  deltas: DeltaFrame[] = [];
  reqs: ReqFrame[] = [];
  ress: ResFrame[] = [];
  invalid: unknown[] = [];
  /** Ack every event as it arrives (off: the test decides what counts as applied). */
  autoAck = false;
  private waiting = new Set<() => void>();

  constructor(host: TestHost) {
    this.client = new HostClient(host.socket, {
      frame: (f) => {
        if (f.t === 'ev') {
          this.evs.push(f);
          if (this.autoAck) this.client.send({ t: 'ack', seq: f.seq });
        } else if (f.t === 'delta') this.deltas.push(f);
        else if (f.t === 'req') this.reqs.push(f);
        else if (f.t === 'res') this.ress.push(f);
        for (const w of [...this.waiting]) w();
      },
      invalid: (v) => this.invalid.push(v),
    });
  }

  async hello(acked = 0): Promise<HelloOkFrame> {
    await this.client.connect();
    const answer = await this.client.hello(acked, 'rev-daemon');
    assert.ok(answer.ok, 'the host speaks this protocol');
    return answer.hello;
  }

  until<T>(what: string, find: () => T | undefined | false | null, ms = 8000): Promise<T> {
    return within(
      what,
      new Promise<T>((resolve) => {
        const check = () => {
          const found = find();
          if (found === undefined || found === false || found === null) return;
          this.waiting.delete(check);
          resolve(found);
        };
        this.waiting.add(check);
        check();
      }),
      ms,
    );
  }

  ev(t: HostEvent['t'], from = 0): Promise<EvFrame> {
    return this.until(`event ${t}`, () => this.evs.slice(from).find((e) => e.ev.t === t));
  }

  /** Sends a `turn.start` and gives the id it went out under. */
  start(prompt: string, id: string = randomUUID()): string {
    assert.ok(this.client.send({ t: 'turn.start', id, input: turnInput(prompt) }));
    return id;
  }

  kinds(from = 0): string[] {
    return this.evs.slice(from).map((e) => e.ev.t);
  }
  seqs(): number[] {
    return this.evs.map((e) => e.seq);
  }
  said(): string[] {
    return this.evs.flatMap((e) => (e.ev.t === 'message' ? [e.ev.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')] : []));
  }
}

function turnInput(prompt: string): WireTurnInput {
  return {
    sid: SID,
    kind: 'code',
    profileId: 'p1',
    model: 'sonnet',
    cwd: null,
    permissionMode: 'ask',
    prompt,
    effort: 'default',
    browser: true,
    additionalDirectories: [],
    sdkSessionId: null,
    configDir: '/nonexistent',
    history: [],
  };
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test('a turn arrives as numbered events between turn.begin and turn.end, with the streaming text beside them', async () => {
  const host = startHost();
  const peer = new Peer(host);
  const hello = await peer.hello();
  assert.deepEqual(
    { proto: hello.proto, rev: hello.rev, engine: hello.engine, pid: hello.pid, seq: hello.seq, turnOpen: hello.turnOpen },
    { proto: HOST_PROTO, rev: 'rev-test', engine: 'claude-code', pid: host.child.pid, seq: 0, turnOpen: false },
  );
  assert.deepEqual(hello.snapshot, { tasks: [], goal: null, processAlive: false });

  peer.start('hello', 'start-1');
  await peer.ev('turn.end');
  // the same start again, as after a reconnect: it does not run twice
  peer.start('hello', 'start-1');
  await pause(150);
  assert.deepEqual(peer.kinds(), ['turn.begin', 'process', 'sdkSession', 'rateLimit', 'message', 'usage', 'turn.end']);
  assert.deepEqual(peer.seqs(), range(1, 7));
  assert.deepEqual(peer.evs[0]?.ev, { t: 'turn.begin', auto: false, start: 'start-1' });
  assert.deepEqual(peer.evs[6]?.ev, { t: 'turn.end' });
  assert.deepEqual(peer.said(), ['Echo: hello']);
  assert.equal(peer.deltas.map((d) => d.text).join(''), 'Echo: hello');
  peer.client.close();
});

/** A connection to the host that the test reads and writes itself: when it reads, and what goes out in one piece. */
async function rawPeer(host: TestHost): Promise<{
  socket: Socket;
  frames(): HostFrame[];
  seen(what: string, cond: () => boolean): Promise<void>;
}> {
  // the host listens once it answers a hello
  const up = new Peer(host);
  await up.hello();
  up.client.close();
  const socket = connect(host.socket);
  after(() => socket.destroy());
  const got: unknown[] = [];
  let changed = () => {};
  const reader = new FrameReader(
    (value) => {
      got.push(value);
      changed();
    },
    () => socket.destroy(),
  );
  socket.setEncoding('utf8');
  socket.on('data', (d: string) => reader.push(d));
  const seen = (what: string, cond: () => boolean) =>
    within(
      what,
      new Promise<void>((resolve) => {
        changed = () => {
          if (cond()) resolve();
        };
        changed();
      }),
    );
  socket.write(encodeFrame({ t: 'hello', proto: HOST_PROTO, rev: 'rev-daemon', acked: 0 }));
  await seen('hello.ok', () => got.length > 0);
  return { socket, frames: () => got.filter(isHostFrame), seen };
}

const ends = (frames: HostFrame[]) => frames.filter((f) => f.t === 'ev' && f.ev.t === 'turn.end').length;

test('text that streams while the daemon does not read arrives when it reads again: no hole in what it shows', async () => {
  const { socket, frames, seen } = await rawPeer(startHost());
  // the first turn's answer is more than the socket holds, so the host is stuck writing it when the second one streams
  socket.pause();
  const big = 'x'.repeat(200_000);
  socket.write(encodeFrame({ t: 'turn.start', id: 'big', input: turnInput(big) }));
  socket.write(encodeFrame({ t: 'turn.start', id: 'slow', input: turnInput('[slow] no hole') }));
  await pause(700);
  socket.resume();
  await seen('both turns', () => ends(frames()) === 2);

  const streamed = new Map<string, string>();
  const said: string[] = [];
  for (const f of frames()) {
    if (f.t === 'delta' && f.part === 'text') streamed.set(f.messageId, (streamed.get(f.messageId) ?? '') + f.text);
    else if (f.t === 'ev' && f.ev.t === 'message') said.push(streamed.get(f.ev.id ?? '') ?? '');
  }
  assert.equal(said.length, 2);
  // the first answer was complete before its text could go out: the message itself carries what did not stream
  assert.ok(`Echo: ${big}`.startsWith(said[0] ?? '?'));
  assert.equal(said[1], 'Echo: [slow] no hole', 'what streamed before the message, in full');
  socket.destroy();
});

test('a stop that arrives right behind a second start stops that one too: it opens and closes without running', async () => {
  const { socket, frames, seen } = await rawPeer(startHost());
  socket.write(encodeFrame({ t: 'turn.start', id: 'one', input: turnInput('[slow] one') }));
  await seen('the first streamed text', () => frames().some((f) => f.t === 'delta'));
  // in one piece, so the stop is there while the host still asks the engine whether the open turn takes the prompt
  socket.write(encodeFrame({ t: 'turn.start', id: 'two', input: turnInput('two') }) + encodeFrame({ t: 'turn.interrupt' }));
  await seen('both turns to end', () => ends(frames()) === 2);
  const evs = frames().flatMap((f) => (f.t === 'ev' ? [f.ev] : []));
  assert.deepEqual(
    evs.filter((e) => e.t === 'turn.begin').map((e) => e.start),
    ['one', 'two'],
  );
  assert.deepEqual(
    evs.filter((e) => e.t === 'message'),
    [],
    'neither turn answered',
  );
  socket.destroy();
});

test('a daemon that drops mid-turn and comes back gets every event after `acked` once, in order', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[slow] restart me');
  await peer.until('the first streamed text', () => peer.deltas.length > 0);
  const before = peer.evs.length;
  assert.ok(before >= 4, 'the turn is under way');
  assert.ok(!peer.kinds().includes('turn.end'));
  // the daemon had applied 2 events when it went down: whatever else it received was lost with it
  peer.client.close();
  await pause(450);

  const back = new Peer(host);
  const hello = await back.hello(2);
  assert.equal(hello.turnOpen, true);
  assert.equal(hello.snapshot.processAlive, true);
  const open = hello.snapshot.openMessage;
  assert.ok(open && open.text.length > 0 && 'Echo: [slow] restart me'.startsWith(open.text), 'what streamed while nobody listened');
  await back.ev('turn.end');
  const last = back.evs.at(-1)?.seq ?? 0;
  assert.deepEqual(back.seqs(), range(3, last), 'from acked + 1, no gap, nothing twice');
  // the first connection's events and the replayed ones are the same events
  for (const e of peer.evs.filter((x) => x.seq > 2))
    assert.deepEqual(
      back.evs.find((x) => x.seq === e.seq),
      e,
    );
  assert.deepEqual(back.said(), ['Echo: [slow] restart me']);
  assert.equal(back.evs.filter((e) => e.ev.t === 'usage').length, 1);
  // streamed text is not kept: the part that came before the reconnect is in the snapshot, the rest arrives live
  assert.equal(open.text + back.deltas.map((d) => d.text).join(''), 'Echo: [slow] restart me');
  back.client.close();

  // nothing was acked since, so another hello with the same number gives the same again ...
  const again = new Peer(host);
  assert.equal((await again.hello(2)).seq, last);
  await again.until('the replay', () => again.evs.length === back.evs.length);
  assert.deepEqual(again.evs, back.evs);
  // ... an ack makes the host forget, also across connections ...
  again.client.send({ t: 'ack', seq: last - 1 });
  await pause(50);
  again.client.close();
  const tail = new Peer(host);
  assert.equal((await tail.hello(0)).turnOpen, false);
  await tail.ev('turn.end');
  await pause(100);
  assert.deepEqual(tail.seqs(), [last], 'acked events are gone for good, whatever a later hello says');
  tail.client.close();
  // ... and a daemon that has it all gets nothing
  const done = new Peer(host);
  assert.equal((await done.hello(last)).seq, last);
  await pause(150);
  assert.deepEqual(done.evs, []);
  done.client.close();
});

test('a request that waits for the daemon is sent again after every hello, under the same id, after the event it follows', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[tool] run it');
  const first = await peer.until('the approval request', () => peer.reqs[0]);
  assert.equal(first.method, 'approval');
  assert.deepEqual(first.params, { tool: 'Bash', input: { command: 'echo hi' } });
  peer.client.close();
  await pause(100);

  const back = new Peer(host);
  const order: string[] = [];
  const hello = await back.hello(0);
  assert.equal(hello.turnOpen, true);
  const again = await back.until('the approval request, again', () => back.reqs[0]);
  assert.deepEqual(again, first);
  order.push(...back.kinds());
  assert.ok(order.includes('tool'), 'the tool_use the request is about was replayed before it');
  back.client.close();

  const third = new Peer(host);
  await third.hello(back.evs.at(-1)?.seq ?? 0);
  assert.deepEqual(await third.until('the approval request, a third time', () => third.reqs[0]), first);
  assert.equal(third.reqs.length, 1);
  third.client.send({ t: 'res', id: first.id, ok: true, result: { allow: true } });
  // a second answer to the same request is not an answer to anything
  third.client.send({ t: 'res', id: first.id, ok: true, result: { allow: false } });
  await third.ev('turn.end');
  assert.deepEqual(third.said(), ['Done.']);
  assert.equal(third.reqs.length, 1);
  third.client.close();
});

test('an approval answered with an error or with nonsense counts as no', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[tool] one');
  const one = await peer.until('the approval request', () => peer.reqs[0]);
  peer.client.send({ t: 'res', id: one.id, ok: true, result: { allow: 'yes' } });
  await peer.ev('turn.end');
  assert.deepEqual(peer.said(), ['Okay, skipped.']);
  const from = peer.evs.length;
  peer.start('[tool] two');
  const two = await peer.until('the second approval request', () => peer.reqs[1]);
  assert.notEqual(two.id, one.id);
  peer.client.send({ t: 'res', id: two.id, ok: false, error: { code: 'not_found', message: 'session is gone' } });
  await peer.ev('turn.end', from);
  assert.deepEqual(peer.said(), ['Okay, skipped.', 'Okay, skipped.']);
  peer.client.close();
});

test('the account environment reaches the engine and nothing else: not the outbox, the spill file or the log', async () => {
  const host = startHost();
  const peer = new Peer(host);
  const hello = await peer.hello();
  peer.start('[env] please');
  const req = await peer.until('the env request', () => peer.reqs[0]);
  assert.equal(req.method, 'env');
  assert.deepEqual(req.params, {});
  peer.client.send({ t: 'res', id: req.id, ok: true, result: { EZAI_FAKE_TOKEN: 's3cr3t-value-41', PATH: '/usr/bin' } });
  await peer.ev('turn.end');
  assert.deepEqual(peer.said(), ['env: EZAI_FAKE_TOKEN,PATH']);
  assert.ok(!JSON.stringify(peer.evs).includes('s3cr3t-value-41'));

  // nothing was acked: at exit all of it goes into the spill file
  peer.client.send({ t: 'shutdown', when: 'now' });
  assert.equal(await within('the host to exit', host.exited), 0);
  const spill = readSpill(host.spill);
  assert.ok(spill, 'a spill file that can be read');
  assert.deepEqual(spill.header, {
    t: 'spill',
    proto: HOST_PROTO,
    hostId: hello.hostId,
    sid: SID,
    engine: 'claude-code',
    seq: spill.events.length,
  });
  assert.deepEqual(spill.events.slice(0, peer.evs.length), peer.evs);
  assert.ok(spill.events.some((e) => e.ev.t === 'message'));
  assert.ok(!readFileSync(host.spill, 'utf8').includes('s3cr3t-value-41'), 'the spill file holds no credentials');
  assert.ok(!host.output().includes('s3cr3t-value-41'), 'the log holds no credentials');
  assert.match(host.output(), /listening/);
  assert.equal(existsSync(host.socket), false, 'the socket is removed at exit');
});

test('turn.interrupt ends the running turn without an error and without an answer', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[slow] stop me');
  await peer.until('the first streamed text', () => peer.deltas.length > 0);
  const streamed = peer.deltas.length;
  peer.client.send({ t: 'turn.interrupt' });
  const end = await peer.ev('turn.end');
  // counted, not timed: the answer comes in three pieces, and at most the one under way still arrives
  assert.ok(peer.deltas.length <= streamed + 1 && peer.deltas.length < 3, 'stops at once, not when the answer is complete');
  assert.deepEqual(end.ev, { t: 'turn.end' });
  assert.deepEqual(peer.said(), []);
  // the host is still there for the next turn
  const from = peer.evs.length;
  peer.start('next');
  await peer.ev('turn.end', from);
  assert.deepEqual(peer.said(), ['Echo: next']);
  peer.client.close();
});

test('an interrupt also settles the approval the turn was waiting for', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[tool] never answered');
  const req = await peer.until('the approval request', () => peer.reqs[0]);
  peer.client.send({ t: 'turn.interrupt' });
  await peer.ev('turn.end');
  peer.client.close();
  // the request is over with its turn: a daemon that comes back is not asked again
  const back = new Peer(host);
  await back.hello(0);
  await back.ev('turn.end');
  await pause(100);
  assert.deepEqual(back.reqs, []);
  back.client.send({ t: 'res', id: req.id, ok: true, result: { allow: true } });
  await pause(100);
  assert.equal(back.kinds().filter((k) => k === 'turn.end').length, 1);
  back.client.close();
});

test('shutdown idle lets the turn finish, then the host closes the engine and exits with nothing left to spill', async () => {
  const host = startHost();
  const peer = new Peer(host);
  peer.autoAck = true;
  await peer.hello();
  peer.start('[slow] finish first');
  await peer.until('the first streamed text', () => peer.deltas.length > 0);
  peer.client.send({ t: 'shutdown', when: 'idle' });
  assert.equal(await within('the host to exit', host.exited), 0);
  assert.deepEqual(peer.said(), ['Echo: [slow] finish first']);
  const kinds = peer.kinds();
  assert.deepEqual(kinds.slice(-2), ['turn.end', 'process'], 'the engine process is closed after the turn');
  assert.deepEqual(peer.evs.at(-1)?.ev, { t: 'process', alive: false });
  assert.equal(existsSync(host.spill), false, 'everything was acked');
  assert.equal(existsSync(host.socket), false);
});

test('shutdown idle on a host that does nothing exits right away', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.client.send({ t: 'shutdown', when: 'idle' });
  assert.equal(await within('the host to exit', host.exited), 0);
  assert.equal(existsSync(host.spill), false);
});

test('shutdown now interrupts the turn and leaves the unacked events, turn.end included, in the spill file', async () => {
  const host = startHost();
  const peer = new Peer(host);
  const hello = await peer.hello();
  peer.start('[slow] cut short');
  await peer.until('the first streamed text', () => peer.deltas.length > 0);
  peer.client.send({ t: 'ack', seq: 2 });
  peer.client.send({ t: 'shutdown', when: 'now' });
  assert.equal(await within('the host to exit', host.exited), 0);

  const spill = readSpill(host.spill);
  assert.ok(spill);
  assert.equal(spill.header.hostId, hello.hostId);
  const seqs = spill.events.map((e) => e.seq);
  assert.deepEqual(seqs, range(3, spill.header.seq), 'what was acked is not in it, the rest without a gap');
  const kinds = spill.events.map((e) => e.ev.t);
  assert.ok(kinds.includes('turn.end'));
  assert.ok(!kinds.includes('message'), 'the answer was never completed');
  assert.deepEqual(spill.events.at(-1)?.ev, { t: 'process', alive: false });
  // what did come over the socket is the same as what the file says
  for (const e of peer.evs.filter((x) => x.seq > 2))
    assert.deepEqual(
      spill.events.find((x) => x.seq === e.seq),
      e,
    );
});

test('a daemon of another protocol version gets hello.ok and can only shut the host down', async () => {
  const host = startHost();
  const peer = new Peer(host);
  const hello = await peer.hello();
  peer.start('[slow] old host');
  await peer.until('the first streamed text', () => peer.deltas.length > 0);
  peer.client.close();

  const frames: unknown[] = [];
  const newer = new HostClient(host.socket, { frame: (f) => frames.push(f), invalid: (v) => frames.push(v) });
  await newer.connect();
  const answer = await newer.hello(0, 'rev-newer', { proto: HOST_PROTO + 1 });
  assert.deepEqual(answer, { ok: false, proto: HOST_PROTO, hostId: hello.hostId, pid: host.child.pid, turnOpen: true });
  // frames of the other version are not acted on, and nothing is replayed in a format the daemon may not know
  newer.send({ t: 'turn.interrupt' });
  newer.send({ t: 'call', id: 1, method: 'mcp', params: {} });
  await pause(200);
  assert.deepEqual(frames, []);
  assert.equal(host.child.exitCode, null);

  newer.send({ t: 'shutdown', when: 'now' });
  assert.equal(await within('the host to exit', host.exited), 0);
  const spill = readSpill(host.spill);
  assert.ok(spill);
  assert.deepEqual(
    spill.events.map((e) => e.seq),
    range(1, spill.header.seq),
  );
  assert.ok(spill.events.some((e) => e.ev.t === 'turn.end'));
});

test('layer 0 frames with members of a later version are still understood', async () => {
  const host = startHost();
  const raw = new HostClient(host.socket, { frame: () => {} });
  await raw.connect();
  // what a later daemon might send: more members, the frozen ones unchanged
  const hello: unknown = { t: 'hello', proto: 7, rev: 'r', acked: 0, capabilities: ['x'] };
  const shutdown: unknown = { t: 'shutdown', when: 'now', reason: 'update' };
  assert.equal(isDaemonFrame(hello), true);
  assert.ok(isDaemonFrame(shutdown));
  // shutdown needs no hello first: whoever finds an orphan can stop it
  raw.send(shutdown);
  assert.equal(await within('the host to exit', host.exited), 0);
});

test('a browser tool call that was with the daemon when it dropped answers "restarted"; it is not carried out twice', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[browser] click');
  const req = await peer.until('the browser tool request', () => peer.reqs[0]);
  assert.equal(req.method, 'browser.tool');
  assert.deepEqual(req.params, { name: 'click', args: { text: 'Go' } });
  peer.client.close();

  const back = new Peer(host);
  await back.hello(0);
  await back.ev('turn.end');
  assert.deepEqual(back.reqs, [], 'not sent again');
  const text = BROWSER_RESTART_RESULT.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
  assert.deepEqual(back.said(), [`browser error: ${text}`]);
  back.client.close();
});

test('a browser tool call made while the daemon is away waits for it', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[browser][slow] click later');
  await peer.ev('turn.begin');
  peer.client.close();
  await pause(600);

  const back = new Peer(host);
  assert.equal((await back.hello(0)).turnOpen, true);
  const req = await back.until('the browser tool request', () => back.reqs[0]);
  assert.equal(req.method, 'browser.tool');
  back.client.send({ t: 'res', id: req.id, ok: true, result: { content: [{ type: 'text', text: 'clicked Go' }] } });
  await back.ev('turn.end');
  assert.deepEqual(back.said(), ['browser: clicked Go']);
  back.client.close();
});

test('a turn the engine starts on its own is announced, and a turn.start that crosses it becomes part of it', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[auto] first');
  await peer.ev('turn.end');
  const from = peer.evs.length;
  const begin = await peer.ev('turn.begin', from);
  assert.deepEqual(begin.ev, { t: 'turn.begin', auto: true });
  const merged = peer.start('and this');
  await peer.ev('turn.end', from);
  await pause(150);
  const kinds = peer.kinds(from);
  assert.deepEqual(peer.evs[from + 1]?.ev, { t: 'turn.merged', start: merged });
  assert.deepEqual(kinds, ['turn.begin', 'turn.merged', 'message', 'turn.end'], 'one turn, one end, for both');
  assert.deepEqual(peer.said().slice(-1), ['Auto turn. Injected: and this']);
  peer.client.close();
});

test('a turn.start during a turn that cannot take it runs after that turn, as a turn of its own', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[slow] one');
  await peer.until('the first streamed text', () => peer.deltas.length > 0);
  peer.start('two');
  await peer.until('both turns to end', () => peer.kinds().filter((k) => k === 'turn.end').length === 2);
  const turns = peer.kinds().filter((k) => k.startsWith('turn.'));
  assert.deepEqual(turns, ['turn.begin', 'turn.end', 'turn.begin', 'turn.end']);
  assert.deepEqual(peer.said(), ['Echo: [slow] one', 'Echo: two']);

  // an interrupt stops the waiting one too: it still opens and closes, so whoever sent it sees it end
  const from = peer.evs.length;
  const streamed = peer.deltas.length;
  peer.start('[slow] three');
  await peer.until('streamed text of the third turn', () => peer.deltas.length > streamed);
  peer.start('four');
  await pause(50);
  peer.client.send({ t: 'turn.interrupt' });
  await peer.until('both turns to end', () => peer.kinds(from).filter((k) => k === 'turn.end').length === 2);
  assert.deepEqual(peer.said(), ['Echo: [slow] one', 'Echo: two']);
  peer.client.close();
});

test('calls reach the runtime and answer with a result of the right shape; a call that does not fit answers bad_request', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  const answerTo = (id: number) => peer.until(`the answer to call ${id}`, () => peer.ress.find((r) => r.id === id));

  // the scripted runtime has none of these: the host answers what "not available" means for each
  peer.client.send({ t: 'call', id: 1, method: 'mcp', params: {} });
  peer.client.send({ t: 'call', id: 2, method: 'rewind', params: { messageId: 'm1', dryRun: true } });
  peer.client.send({ t: 'call', id: 3, method: 'inject', params: { prompt: 'hi' } });
  peer.client.send({ t: 'call', id: 4, method: 'configure', params: { model: 'opus' } });
  const mcp = await answerTo(1);
  assert.ok(mcp.ok && callResultGuards.mcp(mcp.result) && mcp.result === null);
  const rewind = await answerTo(2);
  assert.ok(rewind.ok && callResultGuards.rewind(rewind.result) && rewind.result.canRewind === false);
  const inject = await answerTo(3);
  assert.ok(inject.ok && callResultGuards.inject(inject.result) && inject.result === false);
  const configure = await answerTo(4);
  assert.ok(configure.ok && callResultGuards.configure(configure.result));

  peer.client.close();

  // a call that is not one of this protocol, written by hand: the typed client cannot send it
  const wrong = { t: 'call', id: 5, method: 'rewind', params: { messageId: 7 } };
  assert.equal(isDaemonFrame(wrong), false);
  const raw = connect(host.socket);
  raw.setEncoding('utf8');
  let got = '';
  raw.on('data', (d: string) => {
    got += d;
  });
  raw.write(`${JSON.stringify({ t: 'hello', proto: HOST_PROTO, rev: 'r', acked: 0 })}\n${JSON.stringify(wrong)}\nnot json\n`);
  const deadline = Date.now() + 5000;
  while (got.split('\n').length < 3 && Date.now() < deadline) await pause(20);
  raw.destroy();
  const frames: unknown[] = got
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const refused = frames.filter(isHostFrame).find((f) => f.t === 'res');
  assert.ok(refused && !refused.ok && refused.id === 5);
  assert.equal(refused.error.code, 'bad_request');
});

test('stopTask and close act on the engine process of the session', async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[bg] work');
  await peer.ev('turn.end');
  const started = await peer.ev('task');
  assert.ok(started.ev.t === 'task' && started.ev.task.status === 'running');
  const taskId = started.ev.task.id;
  peer.client.close();

  // a daemon that comes back learns the session's tasks from the snapshot
  const back = new Peer(host);
  const hello = await back.hello(peer.evs.at(-1)?.seq ?? 0);
  assert.deepEqual(
    hello.snapshot.tasks.map((t) => [t.id, t.status]),
    [[taskId, 'running']],
  );
  assert.equal(hello.snapshot.processAlive, true);
  back.client.send({ t: 'call', id: 1, method: 'stopTask', params: { taskId } });
  const stopped = await back.ev('task');
  assert.ok(stopped.ev.t === 'task' && stopped.ev.task.status === 'stopped');
  back.client.send({ t: 'call', id: 2, method: 'close', params: {} });
  const gone = await back.ev('process');
  assert.deepEqual(gone.ev, { t: 'process', alive: false });
  await back.until('both answers', () => back.ress.length === 2);
  assert.ok(back.ress.every((r) => r.ok && r.result === null));
  back.client.close();
});

test('a host with nothing left to do exits on its own; one with an engine process or unacked events stays', async () => {
  const host = startHost({ EZAI_TEST_HOST_IDLE_MS: '150' });
  const peer = new Peer(host);
  await peer.hello();
  await pause(400);
  assert.equal(host.child.exitCode, null, 'a fresh host waits for its first turn');
  peer.start('hello');
  const end = await peer.ev('turn.end');
  peer.client.send({ t: 'ack', seq: end.seq });
  await pause(400);
  assert.equal(host.child.exitCode, null, 'the engine process is alive');
  peer.client.send({ t: 'call', id: 1, method: 'close', params: {} });
  const gone = await peer.ev('process', peer.evs.length);
  await pause(400);
  assert.equal(host.child.exitCode, null, 'the daemon has not acked the last event');
  peer.client.send({ t: 'ack', seq: gone.seq });
  assert.equal(await within('the host to exit', host.exited), 0);
  assert.equal(existsSync(host.spill), false);
  assert.equal(existsSync(host.socket), false);
});

test('a host that is never given a turn does not stay for ever, also not with its daemon connected', async () => {
  const host = startHost({ EZAI_TEST_HOST_UNUSED_MS: '300' });
  const peer = new Peer(host);
  await peer.hello();
  assert.equal(await within('the host to exit', host.exited), 0);
  assert.equal(existsSync(host.socket), false);
});

test('a host without a daemon and without a turn gives up after a while, spilling first', async () => {
  const host = startHost({ EZAI_TEST_HOST_AWAY_MS: '300' });
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[slow] alone');
  await peer.until('the first streamed text', () => peer.deltas.length > 0);
  peer.client.close();
  // the turn takes longer than the limit: the clock only runs once it is over
  assert.equal(await within('the host to exit', host.exited), 0);
  const spill = readSpill(host.spill);
  assert.ok(spill);
  const kinds = spill.events.map((e) => e.ev.t);
  assert.ok(kinds.includes('message'), 'the turn was not cut short');
  assert.deepEqual(kinds.slice(-2), ['turn.end', 'process']);
});

test("SIGTERM acts as a shutdown with when 'now'", async () => {
  const host = startHost();
  const peer = new Peer(host);
  await peer.hello();
  peer.start('[slow] killed');
  await peer.until('the first streamed text', () => peer.deltas.length > 0);
  peer.client.close();
  host.child.kill('SIGTERM');
  assert.equal(await within('the host to exit', host.exited), 0);
  assert.ok(readSpill(host.spill)?.events.some((e) => e.ev.t === 'turn.end'));
});

test('over the outbox cap the turn is stopped and ends with an error', async () => {
  const host = startHost({ EZAI_TEST_HOST_CAP: '200' });
  const peer = new Peer(host);
  await peer.hello();
  // nobody acks: the first events of the turn already fill a cap this small
  peer.start('[slow] too much');
  const end = await peer.ev('turn.end');
  assert.ok(end.ev.t === 'turn.end' && end.ev.error?.code === 'internal');
  assert.deepEqual(peer.said(), [], 'content is not kept beyond the cap');
  peer.client.close();
});

test('frames that do not match the protocol are refused when they are read', () => {
  const input = turnInput('x');
  assert.equal(isDaemonFrame({ t: 'turn.start', id: 's', input }), true);
  assert.equal(isDaemonFrame({ t: 'turn.start', input }), false);
  assert.equal(isDaemonFrame({ t: 'turn.start', id: 's', input: { ...input, permissionMode: 'yolo' } }), false);
  assert.equal(
    isDaemonFrame({
      t: 'turn.start',
      id: 's',
      input: { ...input, history: [{ id: 'm', role: 'user', parts: [{ type: 'video' }], createdAt: '' }] },
    }),
    false,
  );
  const { cwd: _cwd, ...noCwd } = input;
  assert.equal(isDaemonFrame({ t: 'turn.start', id: 's', input: noCwd }), false);
  assert.equal(isDaemonFrame({ t: 'ack', seq: -1 }), false);
  assert.equal(isDaemonFrame({ t: 'ack', seq: '3' }), false);
  assert.equal(isDaemonFrame({ t: 'shutdown', when: 'later' }), false);
  assert.equal(isDaemonFrame({ t: 'res', id: 1, ok: false }), false);
  assert.equal(isDaemonFrame({ t: 'toString' }), false);
  assert.equal(isDaemonFrame(null), false);
  assert.equal(isDaemonFrame([]), false);

  assert.equal(isHostFrame({ t: 'ev', seq: 1, ev: { t: 'turn.end', error: { code: 'internal', message: 'm' } } }), true);
  assert.equal(isHostFrame({ t: 'ev', seq: 1, ev: { t: 'turn.end', error: { code: 'weird', message: 'm' } } }), false);
  assert.equal(isHostFrame({ t: 'ev', seq: 1, ev: { t: 'task', task: { id: 't' } } }), false);
  assert.equal(isHostFrame({ t: 'req', id: 1, method: 'env', params: {} }), true);
  assert.equal(isHostFrame({ t: 'req', id: 1, method: 'secrets', params: {} }), false);
  assert.equal(isHostFrame({ t: 'delta', messageId: 'm', part: 'audio', text: '' }), false);
  const result = (image: object) => ({ type: 'tool_result', toolUseId: 't', content: '', images: [image] });
  assert.equal(isHostFrame({ t: 'ev', seq: 1, ev: { t: 'tool', part: result({ mediaType: 'image/png', data: 'AA==' }) } }), true);
  assert.equal(
    isHostFrame({ t: 'ev', seq: 1, ev: { t: 'tool', part: result({ mediaType: 'image/png', data: '', ref: 's/m/0' }) } }),
    false,
  );
  const option = {
    id: 'qwen/qwen3-coder',
    label: 'Qwen3 Coder',
    profileType: 'api',
    contextWindow: 262_144,
    tools: true,
    kinds: { chat: { ok: true, images: false }, code: { ok: false, reason: 'no_code_client', images: false } },
  };
  assert.equal(isHostFrame({ t: 'ev', seq: 1, ev: { t: 'models', options: [option] } }), true);
  assert.equal(
    isHostFrame({ t: 'ev', seq: 1, ev: { t: 'models', options: [{ ...option, kinds: { chat: { ok: 'yes', images: false } } }] } }),
    false,
  );
});

test('the socket is private from the moment it exists', async () => {
  // the host inherits a loose umask: the mode has to come from the host itself
  const umask = process.umask(0o022);
  const host = startHost();
  process.umask(umask);
  const peer = new Peer(host);
  await peer.hello();
  assert.equal(statSync(host.socket).mode & 0o777, 0o600);
  peer.client.close();
});

/** A socket that takes connections and does what the test says with them: a host that misbehaves. */
async function listener(onConnection: (socket: Socket) => void): Promise<{ path: string; connections: Socket[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'ezh-'));
  dirs.push(dir);
  const path = join(dir, 'l.sock');
  const connections: Socket[] = [];
  const server = createServer((socket) => {
    connections.push(socket);
    onConnection(socket);
  });
  after(() => {
    for (const socket of connections) socket.destroy();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, connections };
}

test('a host that hangs up instead of answering hello: the wait ends at once, not when the timeout is over', async () => {
  const { path } = await listener((socket) => socket.once('data', () => socket.destroy()));
  let closed = 0;
  const client = new HostClient(path, { frame: () => {}, close: () => closed++ });
  await client.connect();
  const begun = Date.now();
  await assert.rejects(client.hello(0, 'rev', { timeoutMs: 20_000 }), /ended before it answered hello/);
  assert.ok(Date.now() - begun < 5000);
  assert.equal(client.connected, false);
  assert.equal(closed, 1);
});

test('a client that is closed while it connects leaves no connection behind', async () => {
  const { path, connections } = await listener(() => {});
  const client = new HostClient(path, { frame: () => {} });
  const connecting = client.connect();
  client.close();
  await assert.rejects(connecting, /closed while it was made/);
  assert.equal(client.connected, false);
  // the connection that was under way is given up: the other end sees it close
  const [socket] = connections;
  if (socket && !socket.destroyed) await within('the connection to close', new Promise((resolve) => socket.once('close', resolve)));
  assert.equal(client.send({ t: 'turn.interrupt' }), false);
});
