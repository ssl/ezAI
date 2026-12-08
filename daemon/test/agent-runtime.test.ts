// AgentRuntime's process bookkeeping and the turn buffer, driven through a stand-in connection.

import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessagePart } from '../../protocol/index.ts';
import { type AgentConnection, AgentRuntime, TurnBuffer } from '../src/sessions/agent-runtime.ts';
import type { SessionHost, TurnInput, TurnSink } from '../src/sessions/runtime.ts';

const host: SessionHost = { task() {}, part() {}, autoTurn: () => null, process() {} };
const sink: TurnSink = {
  delta() {},
  message() {},
  tool() {},
  usage() {},
  sdkSession() {},
  rateLimit() {},
  models() {},
  limit() {},
  approval: async () => ({ allow: false }),
};
function input(over: Partial<TurnInput> = {}): TurnInput {
  return {
    sid: 's1',
    kind: 'code',
    profileId: 'a',
    model: 'm',
    cwd: null,
    permissionMode: 'ask',
    prompt: 'hi',
    effort: 'default',
    browser: false,
    additionalDirectories: [],
    sdkSessionId: null,
    configDir: '/nonexistent',
    history: [],
    env: async () => ({}),
    host,
    ...over,
  };
}

/** A connection whose turns end when the test says so. */
class StubConnection implements AgentConnection {
  closed = false;
  turns = 0;
  interrupts = 0;
  /** What interrupt() does to the running turn; by default the agent ignores it. */
  onInterrupt: () => void = () => {};
  private settle: { resolve(): void; reject(e: Error): void } | null = null;

  turn(): Promise<void> {
    this.turns++;
    return new Promise<void>((resolve, reject) => {
      this.settle = { resolve, reject };
    });
  }
  end(): void {
    this.settle?.resolve();
  }
  fail(message: string): void {
    this.settle?.reject(new Error(message));
  }
  interrupt(): void {
    this.interrupts++;
    this.onInterrupt();
  }
  close(): void {
    this.closed = true;
  }
}

function runtime(): { rt: AgentRuntime; conns: StubConnection[] } {
  const conns: StubConnection[] = [];
  const rt = new AgentRuntime(async () => {
    const conn = new StubConnection();
    conns.push(conn);
    return conn;
  });
  return { rt, conns };
}

/** Lets pending promise callbacks run (connect, the start of a turn). */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function withIdleMs(ms: number, fn: () => Promise<void>): Promise<void> {
  process.env.EZAI_PROCESS_IDLE_MS = String(ms);
  try {
    await fn();
  } finally {
    delete process.env.EZAI_PROCESS_IDLE_MS;
  }
}

function first(conns: StubConnection[]): StubConnection {
  const [conn] = conns;
  assert.ok(conn, 'the runtime connected');
  return conn;
}

test('stop: the agent is asked to interrupt, and the turn ends when it does; the process stays for the next turn', async () => {
  const { rt, conns } = runtime();
  const stop = new AbortController();
  const run = rt.run(input(), sink, stop.signal);
  await tick();
  const conn = first(conns);
  conn.onInterrupt = () => conn.end();
  stop.abort();
  await run;
  assert.equal(conn.interrupts, 1);
  assert.equal(conn.closed, false);
  const next = rt.run(input(), sink, new AbortController().signal);
  await tick();
  conn.end();
  await next;
  assert.equal(conns.length, 1);
  assert.equal(conn.turns, 2);
  rt.closeAll();
  assert.equal(conn.closed, true);
});

test('stop: a turn that fails while being stopped ends quietly and its process is closed; without a stop the failure is raised', async () => {
  const { rt, conns } = runtime();
  const stop = new AbortController();
  const run = rt.run(input(), sink, stop.signal);
  await tick();
  const conn = first(conns);
  conn.onInterrupt = () => conn.fail('interrupted');
  stop.abort();
  await run;
  assert.equal(conn.closed, true);

  const failing = rt.run(input(), sink, new AbortController().signal);
  await tick();
  assert.equal(conns.length, 2);
  conns[1]?.fail('the agent crashed');
  await assert.rejects(failing, /the agent crashed/);
  assert.equal(conns[1]?.closed, true);
});

test('stop: an agent that ignores the interrupt is closed after five seconds, and the turn ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { rt, conns } = runtime();
  const stop = new AbortController();
  let done = false;
  const run = rt.run(input(), sink, stop.signal).then(() => {
    done = true;
  });
  await tick();
  const conn = first(conns);
  stop.abort();
  t.mock.timers.tick(4999);
  await tick();
  assert.equal(conn.closed, false);
  assert.equal(done, false);
  t.mock.timers.tick(1);
  await run;
  assert.equal(conn.interrupts, 1);
  assert.equal(conn.closed, true);
});

test('stop before the process is up: it is closed again and no turn starts', async () => {
  const { rt, conns } = runtime();
  const stop = new AbortController();
  const run = rt.run(input(), sink, stop.signal);
  stop.abort();
  await run;
  const conn = first(conns);
  assert.equal(conn.closed, true);
  assert.equal(conn.turns, 0);
});

test('stop before the message is sent: a process that is already up gets no prompt and stays', async () => {
  const { rt, conns } = runtime();
  const run = rt.run(input(), sink, new AbortController().signal);
  await tick();
  const conn = first(conns);
  conn.end();
  await run;
  const stop = new AbortController();
  stop.abort();
  await rt.run(input(), sink, stop.signal);
  assert.equal(conn.turns, 1);
  assert.equal(conn.interrupts, 0);
  assert.equal(conn.closed, false);
  rt.closeAll();
});

test('idle: the process is kept between turns and closed once it has been idle long enough', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withIdleMs(60_000, async () => {
    const { rt, conns } = runtime();
    for (let n = 0; n < 2; n++) {
      const run = rt.run(input(), sink, new AbortController().signal);
      await tick();
      first(conns).end();
      await run;
      // well inside the idle time: the next turn finds the same process and stops the clock
      t.mock.timers.tick(59_000);
    }
    const conn = first(conns);
    assert.equal(conns.length, 1);
    assert.equal(conn.turns, 2);
    assert.equal(conn.closed, false);
    t.mock.timers.tick(999);
    assert.equal(conn.closed, false);
    t.mock.timers.tick(1);
    assert.equal(conn.closed, true);
    // the next turn starts a new process
    const run = rt.run(input(), sink, new AbortController().signal);
    await tick();
    assert.equal(conns.length, 2);
    conns[1]?.end();
    await run;
    rt.closeAll();
  });
});

test('idle: a running turn is not cut short by the idle clock of the turn before it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withIdleMs(60_000, async () => {
    const { rt, conns } = runtime();
    const one = rt.run(input(), sink, new AbortController().signal);
    await tick();
    const conn = first(conns);
    conn.end();
    await one;
    const two = rt.run(input(), sink, new AbortController().signal);
    await tick();
    t.mock.timers.tick(180_000);
    assert.equal(conn.closed, false);
    conn.end();
    await two;
    rt.closeAll();
  });
});

test('a one-off run closes its process at once; another folder or a process that died gets a new one', async () => {
  const { rt, conns } = runtime();
  const once = rt.run(input({ host: undefined }), sink, new AbortController().signal);
  await tick();
  first(conns).end();
  await once;
  assert.equal(first(conns).closed, true);

  const a = rt.run(input({ cwd: '/a' }), sink, new AbortController().signal);
  await tick();
  conns[1]?.end();
  await a;
  const b = rt.run(input({ cwd: '/b' }), sink, new AbortController().signal);
  await tick();
  assert.equal(conns.length, 3);
  assert.equal(conns[1]?.closed, true);
  conns[2]?.end();
  await b;
  conns[2]?.close(); // the process died between turns
  const c = rt.run(input({ cwd: '/b' }), sink, new AbortController().signal);
  await tick();
  assert.equal(conns.length, 4);
  conns[3]?.end();
  await c;
  rt.closeAll();
});

test('turn buffer: what streamed becomes one message under the id of its deltas; the next segment starts clean', () => {
  const deltas: Array<[string, string, string]> = [];
  const messages: Array<{ parts: MessagePart[]; model?: string; id?: string }> = [];
  const buffer = new TurnBuffer({
    ...sink,
    delta: (id, part, text) => deltas.push([id, part, text]),
    message: (parts, model, id) => messages.push({ parts, model, id }),
  });
  buffer.flush('m'); // nothing streamed: no empty message
  assert.deepEqual(messages, []);
  buffer.append('thinking', 'hm');
  buffer.append('text', 'Hel');
  buffer.append('text', 'lo');
  buffer.flush('m');
  buffer.append('text', 'draft');
  buffer.setText('Final');
  buffer.flush();
  const ids = [...new Set(deltas.map((d) => d[0]))];
  assert.equal(ids.length, 2);
  assert.deepEqual(messages, [
    {
      parts: [
        { type: 'thinking', text: 'hm' },
        { type: 'text', text: 'Hello' },
      ],
      model: 'm',
      id: ids[0],
    },
    { parts: [{ type: 'text', text: 'Final' }], model: undefined, id: ids[1] },
  ]);
});
