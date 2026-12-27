// One session's engine in a process of its own. The host knows no database and no account: credentials come from the daemon per turn and are never kept or logged.
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import type { AgentTask, SessionGoal } from '../../../protocol/index.ts';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import type { McpLaunch } from '../lib/mcp-client.ts';
import type { Engine } from '../lib/providers.ts';
import { buildBrowserMcp, type ToolResult } from '../sessions/browser-tools.ts';
import type { Engines } from '../sessions/engines.ts';
import type { ApprovalDecision, ApprovalRequest, Runtime, SessionHost, TurnInput, TurnSink } from '../sessions/runtime.ts';
import { Outbox } from './outbox.ts';
import {
  BROWSER_RESTART_RESULT,
  type CallFrame,
  type CallResults,
  COMPUTER_RESTART_RESULT,
  type DeltaFrame,
  encodeFrame,
  FrameReader,
  type HelloFrame,
  type HelloOkFrame,
  HOST_PROTO,
  type HostEvent,
  IMAGE_RESTART_RESULT,
  isDaemonFrame,
  isHello,
  isShutdown,
  type ReqFrame,
  type ResFrame,
  reqResultGuards,
  spillPathFor,
  type WireError,
  type WireTurnInput,
  wireError,
} from './protocol.ts';

export interface HostOptions {
  sid: string;
  engine: Engine;
  socket: string;
  rev: string;
  engines: Engines;
  /** Makes the browser MCP server out of a function that runs one tool. Default: the real one. */
  browserServer?: (call: (name: string, args: unknown) => Promise<ToolResult>) => Promise<unknown>;
  /** Where unacked events go at exit. Default: next to the socket. */
  spill?: string;
  /** Exit after this long without a daemon and without a turn. */
  awayExitMs?: number;
  /** Exit after this long with nothing left to do: no turn, no engine process, nothing unacked. */
  idleExitMs?: number;
  /** The same for a host that never had a turn. */
  unusedExitMs?: number;
  outboxCap?: number;
  log?: (line: string) => void;
}

const AWAY_EXIT_MS = 30 * 60_000;
const IDLE_EXIT_MS = 10_000;
/** How long a host that never got a turn waits for one: its daemon may have dropped the turn it was started for. */
const UNUSED_EXIT_MS = 60_000;
/** How long an interrupted turn gets to end before the host exits anyway. */
const INTERRUPT_GRACE_MS = 2000;
/** How long a connected daemon gets to ack the last events before they go to the spill file as well. */
const DRAIN_MS = 1500;

interface Link {
  socket: Socket;
  /** The last event written to this connection. */
  cursor: number;
  /** The socket's buffer is full: writing waits for 'drain'. */
  blocked: boolean;
  /** False for a daemon of another protocol version: it only gets `hello.ok` and may only say `shutdown`. */
  speaks: boolean;
  /** How much of the message that is being streamed this connection has had: its id and the length of each part. */
  sent: { id: string; text: number; thinking: number } | null;
}

interface Turn {
  abort: AbortController;
  /** Set when the host itself ended the turn: goes into `turn.end`. */
  error?: WireError;
  /** The host stops while this turn runs: goes into `turn.end`. */
  cut?: boolean;
}

type Answer = { why: 'res'; res: ResFrame } | { why: 'lost' } | { why: 'cancelled' };

interface PendingRequest {
  frame: ReqFrame;
  line: string;
  /** Goes out after this event, so the daemon has seen what the request is about. */
  after: number;
  sentTo: Link | null;
  /** The turn that asked: when it ends, nobody waits for the answer any more. */
  owner: Turn | null;
  done(answer: Answer): void;
}

/** How many `turn.start` ids are remembered, to tell a start that is sent again from a new one. */
const STARTS_KEPT = 64;

const ENGINES: Record<Engine, true> = { 'claude-code': true, codex: true, acp: true };
function isEngine(v: string): v is Engine {
  return Object.hasOwn(ENGINES, v);
}

/** The options a host process is started with: `--sid`, `--engine`, `--socket`, `--rev`, and optionally `--spill`. */
export function hostArgs(argv: string[]): Pick<HostOptions, 'sid' | 'engine' | 'socket' | 'rev' | 'spill'> {
  const given = new Map<string, string>();
  for (let i = 0; i + 1 < argv.length; i += 2) given.set(argv[i] ?? '', argv[i + 1] ?? '');
  const need = (name: string): string => {
    const v = given.get(`--${name}`);
    if (!v) throw new Error(`session host: --${name} is required`);
    return v;
  };
  const engine = need('engine');
  if (!isEngine(engine)) throw new Error(`session host: unknown engine ${engine}`);
  const spill = given.get('--spill');
  return { sid: need('sid'), engine, socket: need('socket'), rev: need('rev'), ...(spill ? { spill } : {}) };
}

async function runtimeOf(engine: Engine, engines: Engines): Promise<Runtime> {
  if (engine === 'codex') return (await import('../sessions/codex-runtime.ts')).createCodexRuntime();
  if (engine === 'acp') return (await import('../sessions/acp-runtime.ts')).createAcpRuntime();
  return engines.claudeCode();
}

/** Resolves when the host is done; the caller ends the process. */
export async function runHost(opts: HostOptions): Promise<void> {
  const log = opts.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  const browserServer = opts.browserServer ?? buildBrowserMcp;
  const spillFile = opts.spill ?? spillPathFor(opts.socket);
  const runtime = await runtimeOf(opts.engine, opts.engines);
  const hostId = randomUUID();
  const outbox = new Outbox(opts.outboxCap);

  const tasks = new Map<string, AgentTask>();
  let goal: SessionGoal | null = null;
  let control: { stopTask(taskId: string): Promise<void>; close(): void } | null = null;
  let openMessage: { id: string; text: string; thinking: string } | null = null;
  let turn: Turn | null = null;
  /** Every `turn.start` that could not go into the open turn. One that was stopped meanwhile only opens and closes, so the daemon still sees its begin and end. */
  const queue: Array<{ id: string; input: WireTurnInput; stopped: boolean }> = [];
  /** The `turn.start`s that wait to hear whether the open turn takes their prompt. */
  const merging = new Set<{ stopped: boolean }>();
  /** The ids of the `turn.start`s that arrived, newest last. */
  const starts: string[] = [];
  let link: Link | null = null;
  const requests = new Map<number, PendingRequest>();
  let nextRequest = 1;
  let calls = 0;
  /** A fresh host has nothing to do yet: it gets longer than one that served a turn before it exits for being idle. */
  let used = false;
  let stopWhenIdle = false;
  let finishing = false;
  let awayTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const watchers = new Set<() => void>();
  let finished: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    finished = resolve;
  });

  // sending
  /** False when the socket's buffer is full: nothing more is written to this connection until it has drained. */
  function write(l: Link, line: string): boolean {
    if (l.socket.write(line)) return true;
    l.blocked = true;
    l.socket.once('drain', () => {
      l.blocked = false;
      pump();
    });
    return false;
  }

  /** Writes what the current connection has not had yet, in order: events, and requests after the event they follow. */
  function pump(): void {
    const l = link;
    if (!l?.speaks || l.blocked) return;
    for (;;) {
      for (const r of requests.values()) {
        if (r.sentTo === l || r.after > l.cursor) continue;
        r.sentTo = l;
        l.socket.write(r.line);
      }
      const next = outbox.get(l.cursor + 1);
      if (!next) {
        flushStream();
        return;
      }
      l.cursor = next.seq;
      if (!write(l, next.line)) return;
    }
  }

  function emit(ev: HostEvent): void {
    // over the cap only what keeps the daemon's picture right still gets in: content is dropped
    if (outbox.full && (ev.t === 'message' || ev.t === 'tool' || ev.t === 'part')) return;
    outbox.push(ev);
    if (outbox.full && turn && !turn.error) {
      log('outbox is full: stopping the turn');
      turn.error = { code: 'internal', message: 'ezAI was away for too long: the turn was stopped because its output could not be kept' };
      turn.abort.abort();
    }
    pump();
  }

  /** Streaming text is not kept as events. What could not go out follows as one piece the next time, so the daemon's text has no hole. */
  function flushStream(): void {
    const l = link;
    if (!l?.speaks || l.blocked || l.cursor !== outbox.seq) return;
    const open = openMessage;
    if (!open) {
      l.sent = null;
      return;
    }
    if (l.sent?.id !== open.id) l.sent = { id: open.id, text: 0, thinking: 0 };
    for (const part of ['thinking', 'text'] as const) {
      const text = open[part].slice(l.sent[part]);
      if (!text) continue;
      l.sent[part] = open[part].length;
      const frame: DeltaFrame = { t: 'delta', messageId: open.id, part, text };
      if (!write(l, encodeFrame(frame))) return;
    }
  }

  function ask(frame: ReqFrame, done: (answer: Answer) => void): void {
    requests.set(frame.id, { frame, line: encodeFrame(frame), after: outbox.seq, sentTo: null, owner: turn, done });
    pump();
  }

  function approval(req: ApprovalRequest): Promise<ApprovalDecision> {
    return new Promise((resolve) => {
      ask({ t: 'req', id: nextRequest++, method: 'approval', params: req }, (a) => {
        // no usable answer (turn over, daemon refused) means no
        resolve(a.why === 'res' && a.res.ok && reqResultGuards.approval(a.res.result) ? a.res.result : { allow: false });
      });
    });
  }

  function env(): Promise<Record<string, string>> {
    return new Promise((resolve, reject) => {
      ask({ t: 'req', id: nextRequest++, method: 'env', params: {} }, (a) => {
        if (a.why !== 'res') reject(new Error('the turn ended before the account could be read'));
        else if (!a.res.ok) reject(new Error(a.res.error.message));
        else if (reqResultGuards.env(a.res.result)) resolve(a.res.result);
        else reject(new Error('the daemon answered the env request with something else'));
      });
    });
  }

  function mcpServers(): Promise<McpLaunch[]> {
    return new Promise((resolve, reject) => {
      ask({ t: 'req', id: nextRequest++, method: 'mcp', params: {} }, (a) => {
        if (a.why !== 'res') reject(new Error('the turn ended before the MCP servers could be read'));
        else if (!a.res.ok) reject(new Error(a.res.error.message));
        else if (reqResultGuards.mcp(a.res.result)) resolve(a.res.result);
        else reject(new Error('the daemon answered the mcp request with something else'));
      });
    });
  }

  function computerTool(name: string, args: unknown): Promise<ToolResult> {
    return new Promise((resolve, reject) => {
      ask({ t: 'req', id: nextRequest++, method: 'computer.tool', params: { name, args } }, (a) => {
        if (a.why === 'lost') resolve(COMPUTER_RESTART_RESULT);
        else if (a.why === 'cancelled') reject(new Error('the turn ended'));
        else if (!a.res.ok) reject(new Error(a.res.error.message));
        else if (reqResultGuards['computer.tool'](a.res.result)) resolve(a.res.result);
        else reject(new Error('the daemon answered the computer tool with something else'));
      });
    });
  }

  function imageTool(name: string, args: unknown): Promise<ToolResult> {
    return new Promise((resolve, reject) => {
      ask({ t: 'req', id: nextRequest++, method: 'image.tool', params: { name, args } }, (a) => {
        if (a.why === 'lost') resolve(IMAGE_RESTART_RESULT);
        else if (a.why === 'cancelled') reject(new Error('the turn ended'));
        else if (!a.res.ok) reject(new Error(a.res.error.message));
        else if (reqResultGuards['image.tool'](a.res.result)) resolve(a.res.result);
        else reject(new Error('the daemon answered the picture tool with something else'));
      });
    });
  }

  function browserTool(name: string, args: unknown): Promise<ToolResult> {
    return new Promise((resolve, reject) => {
      ask({ t: 'req', id: nextRequest++, method: 'browser.tool', params: { name, args } }, (a) => {
        if (a.why === 'lost') resolve(BROWSER_RESTART_RESULT);
        else if (a.why === 'cancelled') reject(new Error('the turn ended'));
        else if (!a.res.ok) reject(new Error(a.res.error.message));
        else if (reqResultGuards['browser.tool'](a.res.result)) resolve(a.res.result);
        else reject(new Error('the daemon answered the browser tool with something else'));
      });
    });
  }

  // turns
  /** `startId`: the `turn.start` this turn answers. */
  function begin(auto: boolean, startId?: string): Turn {
    const t: Turn = { abort: new AbortController() };
    // a stopped turn must not keep waiting for the user or the daemon: the engine only ends once it has its answers
    t.abort.signal.addEventListener('abort', () => cancelRequests(t), { once: true });
    turn = t;
    used = true;
    emit({ t: 'turn.begin', auto, ...(startId === undefined ? {} : { start: startId }) });
    settle();
    return t;
  }

  function cancelRequests(t: Turn): void {
    for (const [id, r] of requests) {
      if (r.owner !== t) continue;
      requests.delete(id);
      r.done({ why: 'cancelled' });
    }
  }

  function end(t: Turn, err?: unknown): void {
    if (turn !== t) return;
    turn = null;
    openMessage = null;
    cancelRequests(t);
    const error = t.error ?? (err === undefined ? undefined : wireError(err));
    emit({ t: 'turn.end', ...(error ? { error } : {}), ...(t.cut ? { cut: true } : {}) });
    log(error ? 'turn ended with an error' : 'turn ended');
    const next = finishing ? undefined : queue.shift();
    if (next) {
      if (next.stopped) end(begin(false, next.id));
      else start(next.id, next.input);
    }
    settle();
  }

  function sinkFor(t: Turn): TurnSink {
    // a runtime that still reports after its turn ended has nothing to report to
    const open = () => turn === t;
    return {
      delta(messageId, part, text) {
        if (!open()) return;
        if (openMessage?.id !== messageId) openMessage = { id: messageId, text: '', thinking: '' };
        openMessage[part] += text;
        flushStream();
      },
      message(parts, model, id) {
        if (!open()) return;
        if (id === undefined || openMessage?.id === id) openMessage = null;
        emit({ t: 'message', parts, model, id });
      },
      tool: (part) => void (open() && emit({ t: 'tool', part })),
      approval: (req) => (open() ? approval(req) : Promise.resolve({ allow: false })),
      usage: (usage) => void (open() && emit({ t: 'usage', usage })),
      sdkSession: (id) => void (open() && emit({ t: 'sdkSession', id })),
      rateLimit: (info) => void (open() && emit({ t: 'rateLimit', info })),
      limit: (message) => void (open() && emit({ t: 'limit', message })),
      models: (options) => void (open() && emit({ t: 'models', options })),
      compacting: () => void (open() && emit({ t: 'compacting' })),
      compacted: (c) => void (open() && emit({ t: 'compacted', c })),
    };
  }

  const sessionHost: SessionHost = {
    task(task) {
      tasks.set(task.id, task);
      emit({ t: 'task', task });
      settle();
    },
    part: (part) => emit({ t: 'part', part }),
    // answered here and now, without the daemon: it learns about the turn from `turn.begin`
    autoTurn() {
      if (turn || finishing) return null;
      log('turn began (started by the engine)');
      const t = begin(true);
      return { sink: sinkFor(t), signal: t.abort.signal, end: (err) => end(t, err) };
    },
    goal(g) {
      goal = g;
      emit({ t: 'goal', goal: g });
    },
    modelSwitched: (sw) => emit({ t: 'modelSwitched', sw }),
    process(ctl) {
      control = ctl;
      emit({ t: 'process', alive: ctl !== null });
      settle();
    },
    note: log,
  };

  function start(id: string, wire: WireTurnInput): void {
    log('turn began');
    const t = begin(false, id);
    if (wire.sid !== opts.sid) {
      end(t, { code: 'bad_request', message: `this host serves session ${opts.sid}` });
      return;
    }
    const input: TurnInput = {
      ...wire,
      env,
      host: sessionHost,
      ...(wire.kind === 'code' ? { mcpServers } : {}),
      ...(wire.browser ? { browserServer: () => browserServer(browserTool) } : {}),
      ...(wire.computer ? { computerTool } : {}),
      ...(wire.drawing ? { imageTool } : {}),
    };
    // inside a promise chain, so a runtime that throws before its first await ends the turn as well
    Promise.resolve()
      .then(() => runtime.run(input, sinkFor(t), t.abort.signal))
      .then(
        () => end(t),
        (e: unknown) => end(t, e),
      );
  }

  /** `turn.start`. When a turn is open already (the engine began one on its own), the prompt goes into that turn. */
  async function startOrMerge(id: string, wire: WireTurnInput): Promise<void> {
    // sent again by a daemon that could not know whether it arrived: it did
    if (starts.includes(id)) return;
    starts.push(id);
    if (starts.length > STARTS_KEPT) starts.shift();
    if (!turn) return start(id, wire);
    let injected = false;
    // a stop that arrives while the engine is asked is meant for this start as well
    const asked = { stopped: false };
    merging.add(asked);
    try {
      injected = (await runtime.inject?.(opts.sid, wire.prompt, wire.images, wire.messageId)) ?? false;
    } catch {
      injected = false;
    } finally {
      merging.delete(asked);
    }
    if (finishing) return;
    if (injected) {
      // the turn may have ended while the engine took the prompt: then this one opens and closes at once
      if (turn) emit({ t: 'turn.merged', start: id });
      else end(begin(false, id));
    } else if (turn) queue.push({ id, input: wire, stopped: asked.stopped });
    else if (asked.stopped) end(begin(false, id));
    else start(id, wire);
  }

  function interrupt(): void {
    for (const q of queue) q.stopped = true;
    for (const asked of merging) asked.stopped = true;
    turn?.abort.abort();
  }

  // calls from the daemon
  async function answer(f: CallFrame): Promise<CallResults[CallFrame['method']]> {
    switch (f.method) {
      case 'inject':
        return (await runtime.inject?.(opts.sid, f.params.prompt, f.params.images, f.params.messageId)) ?? false;
      case 'rewind':
        return (
          (await runtime.rewind?.(opts.sid, f.params.messageId, f.params.dryRun)) ?? {
            canRewind: false,
            error: 'not supported by this engine',
          }
        );
      case 'mcp':
        return (await runtime.mcp?.(opts.sid)) ?? null;
      case 'commands':
        return (await runtime.commands?.(opts.sid)) ?? null;
      case 'mcpToggle':
        return (await runtime.mcpToggle?.(opts.sid, f.params.name, f.params.enabled)) ?? false;
      case 'configure':
        await runtime.configure?.(opts.sid, f.params);
        return null;
      case 'close':
        runtime.close?.(opts.sid);
        return null;
      case 'stopTask':
        await control?.stopTask(f.params.taskId);
        return null;
    }
  }

  function respond(l: Link, res: ResFrame): void {
    if (link === l) l.socket.write(encodeFrame(res));
  }

  function call(l: Link, f: CallFrame): void {
    calls++;
    answer(f)
      .then(
        (result) => respond(l, { t: 'res', id: f.id, ok: true, result }),
        (e: unknown) => respond(l, { t: 'res', id: f.id, ok: false, error: wireError(e) }),
      )
      .finally(() => {
        calls--;
        settle();
      });
  }

  // connection
  function hello(l: Link, f: HelloFrame): void {
    if (link && link !== l) {
      const old = link;
      drop(old);
      old.socket.destroy();
    }
    link = l;
    l.speaks = f.proto === HOST_PROTO;
    l.blocked = false;
    if (l.speaks) {
      outbox.ack(f.acked);
      l.cursor = outbox.acked;
      // `hello.ok` carries the open message as far as it is now
      l.sent = openMessage ? { id: openMessage.id, text: openMessage.text.length, thinking: openMessage.thinking.length } : null;
      // every request that waits for an answer goes out again, under the id it had
      for (const r of requests.values()) r.sentTo = null;
    }
    const ok: HelloOkFrame = {
      t: 'hello.ok',
      proto: HOST_PROTO,
      hostId,
      rev: opts.rev,
      engine: opts.engine,
      pid: process.pid,
      seq: outbox.seq,
      turnOpen: turn !== null,
      snapshot: { tasks: [...tasks.values()], goal, processAlive: control !== null, ...(openMessage ? { openMessage } : {}) },
    };
    l.socket.write(encodeFrame(ok));
    log(l.speaks ? `daemon connected (acked ${f.acked}, at ${outbox.seq})` : `daemon of protocol ${f.proto} connected: only shutdown`);
    pump();
    settle();
  }

  function drop(l: Link): void {
    if (link !== l) return;
    link = null;
    log('daemon disconnected');
    for (const [id, r] of requests) {
      // a tool call the daemon may have carried out is not asked again
      if (r.sentTo !== l || (r.frame.method !== 'browser.tool' && r.frame.method !== 'computer.tool')) continue;
      requests.delete(id);
      r.done({ why: 'lost' });
    }
    settle();
  }

  function receive(l: Link, value: unknown): void {
    if (isHello(value)) hello(l, value);
    // layer 0: understood from anyone who can reach the socket, whatever version they are
    else if (isShutdown(value)) shutdown(value.when);
    else if (link !== l || !l.speaks) return;
    else if (!isDaemonFrame(value)) refuse(l, value);
    else if (value.t === 'turn.start') {
      if (!finishing) void startOrMerge(value.id, value.input);
    } else if (value.t === 'turn.interrupt') interrupt();
    else if (value.t === 'call') call(l, value);
    else if (value.t === 'res') {
      const r = requests.get(value.id);
      if (!r) return;
      requests.delete(value.id);
      r.done({ why: 'res', res: value });
      settle();
    } else if (value.t === 'ack') {
      // only what this connection was sent can have been applied
      if (value.seq <= l.cursor) outbox.ack(value.seq);
      settle();
    }
  }

  /** A frame that is not one of ours. Whoever waits for an answer to it gets one; the rest is only noted. */
  function refuse(l: Link, value: unknown): void {
    const t = isRecord(value) && typeof value.t === 'string' ? value.t : '?';
    log(`ignored a frame that does not match the protocol (${t.slice(0, 40)})`);
    const error: WireError = { code: 'bad_request', message: `${t.slice(0, 40)} does not match host protocol ${HOST_PROTO}` };
    if (!isRecord(value)) return;
    if (value.t === 'call' && typeof value.id === 'number') respond(l, { t: 'res', id: value.id, ok: false, error });
    else if (value.t === 'turn.start' && !turn && !finishing) end(begin(false, typeof value.id === 'string' ? value.id : undefined), error);
  }

  // ending
  /** Resolves when `cond` holds, or after `ms`. `cond` is looked at whenever the host's state changes. */
  function until(cond: () => boolean, ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (cond()) return resolve();
      const stop = () => {
        clearTimeout(timer);
        watchers.delete(check);
        resolve();
      };
      const check = () => {
        if (cond()) stop();
      };
      const timer = setTimeout(stop, ms);
      watchers.add(check);
    });
  }

  const busy = () => turn !== null || queue.length > 0 || calls > 0;
  const tasksRunning = () => control !== null && [...tasks.values()].some((t) => t.status === 'running' || t.status === 'pending');
  const nothingLeft = () => !busy() && control === null && outbox.size === 0 && requests.size === 0;

  /** Called after every change of state: decides whether it is time to go, and keeps the two exit timers right. */
  function settle(): void {
    for (const check of [...watchers]) check();
    if (finishing) return;
    if (stopWhenIdle && !busy() && !tasksRunning()) return void finish('told to stop when idle');
    const away = !link?.speaks && turn === null;
    if (away && !awayTimer) awayTimer = setTimeout(() => void finish('no daemon for too long'), opts.awayExitMs ?? AWAY_EXIT_MS);
    if (!away && awayTimer) {
      clearTimeout(awayTimer);
      awayTimer = null;
    }
    const idle = nothingLeft();
    if (idle && !idleTimer) {
      const ms = used ? (opts.idleExitMs ?? IDLE_EXIT_MS) : (opts.unusedExitMs ?? UNUSED_EXIT_MS);
      idleTimer = setTimeout(() => void finish('nothing left to do'), ms);
    }
    if (!idle && idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function shutdown(when: 'idle' | 'now'): void {
    if (when === 'now') return void finish('told to stop now');
    stopWhenIdle = true;
    settle();
  }

  function writeSpill(): void {
    try {
      if (outbox.spill(spillFile, { proto: HOST_PROTO, hostId, sid: opts.sid, engine: opts.engine }))
        log(`left ${outbox.size} unacked events in ${spillFile}`);
    } catch (e) {
      log(`could not write the spill file: ${errText(e)}`);
    }
  }

  async function finish(reason: string): Promise<void> {
    if (finishing) return;
    finishing = true;
    log(`stopping: ${reason}`);
    if (awayTimer) clearTimeout(awayTimer);
    if (idleTimer) clearTimeout(idleTimer);
    const open = turn;
    if (open) {
      open.cut = true;
      open.abort.abort();
      await until(() => turn !== open, INTERRUPT_GRACE_MS);
      // the daemon must learn the turn is over even when the engine did not get round to saying so
      end(open);
    }
    try {
      runtime.closeAll?.();
    } catch (e) {
      log(`closing the engine failed: ${errText(e)}`);
    }
    // a daemon that is there gets a moment to take the last events, so they need no spill file
    if (link?.speaks) await until(() => outbox.size === 0 || !link?.speaks, DRAIN_MS);
    writeSpill();
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    process.off('uncaughtException', onCrash);
    process.off('unhandledRejection', onRejection);
    link?.socket.end();
    server.close();
    rmSync(opts.socket, { force: true });
    log('stopped');
    finished();
  }

  const onSignal = () => void finish('signal');
  // same policy as the daemon: a rejection nobody handled is logged, an exception nobody caught ends the process
  const onRejection = (e: unknown) => log(`unhandled promise rejection (host keeps running): ${errText(e)}`);
  const onCrash = (e: unknown) => {
    log(`uncaught exception: ${errText(e)}`);
    process.exitCode = 1;
    // first, and synchronously: what happens after an error like this cannot be counted on
    writeSpill();
    void finish('uncaught exception');
  };

  const server = createServer((socket) => {
    const l: Link = { socket, cursor: 0, blocked: false, speaks: false, sent: null };
    const reader = new FrameReader(
      (value) => receive(l, value),
      () => socket.destroy(),
    );
    socket.setEncoding('utf8');
    socket.on('data', (d: string | Buffer) => reader.push(typeof d === 'string' ? d : d.toString('utf8')));
    socket.on('error', () => {
      /* 'close' follows and is where the connection is given up */
    });
    socket.on('close', () => drop(l));
  });

  mkdirSync(dirname(opts.socket), { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // the socket file is made inside listen(), so the umask makes it private from the start; a chmod afterwards would leave a gap
    const umask = process.umask(0o177);
    try {
      server.listen(opts.socket, () => {
        server.off('error', reject);
        resolve();
      });
    } finally {
      process.umask(umask);
    }
  });
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  process.on('uncaughtException', onCrash);
  process.on('unhandledRejection', onRejection);
  log(`host ${hostId} for session ${opts.sid} (${opts.engine}, pid ${process.pid}) listening`);
  settle();
  return done;
}
