// A Runtime whose engine runs in the session's host process. It keeps nothing a daemon restart must survive: what was applied is counted by whoever delivers the frames.
import { randomUUID } from 'node:crypto';
import type { ImageData, PermissionMode } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import type {
  CallMethod,
  CallParams,
  CallResults,
  DaemonFrame,
  DeltaFrame,
  HelloOkFrame,
  HostEvent,
  ReqFrame,
  ResFrame,
  WireTurnInput,
} from '../host/protocol.ts';
import { wireError } from '../host/protocol.ts';
import { errText } from '../lib/errors.ts';
import type { McpLaunch } from '../lib/mcp-client.ts';
import type { Engine } from '../lib/providers.ts';
import type { ToolResult } from './browser-tools.ts';
import type { Runtime, SessionHost, TurnInput, TurnSink } from './runtime.ts';
import { primeHistory } from './transfer.ts';

export interface HostLinks {
  /** `idle`: nothing of the session runs in its host, so a host of an older version may be replaced. */
  ensure(sid: string, engine: Engine, idle: boolean): Promise<void>;
  /** False when the frame could not be sent: no host, or no connection right now. */
  send(sid: string, frame: DaemonFrame): boolean;
  call<M extends CallMethod>(sid: string, method: M, params: CallParams[M]): Promise<CallResults[M]>;
  has(sid: string): boolean;
}

export interface TurnHandle {
  sink: TurnSink;
  signal: AbortSignal;
  end(err?: unknown): void;
}

export interface RemoteDeps {
  links: HostLinks;
  engine(sid: string): Engine;
  sessionHost(sid: string): SessionHost;
  env(sid: string): Promise<Record<string, string>>;
  /** The user's MCP servers for the session's account, secrets included. */
  mcp(sid: string): Promise<McpLaunch[]>;
  browserTool(sid: string, name: string, args: unknown): Promise<ToolResult>;
  computerTool(sid: string, name: string, args: unknown): Promise<ToolResult>;
  imageTool(sid: string, name: string, args: unknown): Promise<ToolResult>;
  /** Settles the turn the sessions module has open for the session, here and now. */
  settle(sid: string, err?: unknown): void;
  /** Re-opens the turn that was under way when the previous daemon stopped. Null when that is not possible. */
  resume(sid: string): TurnHandle | null;
  /** The session's turn was cut off: its host is gone. */
  interrupted(sid: string): void;
  /** True while a background task of the session runs. */
  tasksRunning(sid: string): boolean;
  /** Everything the host had to tell from before it was connected has been applied, or the host is gone. */
  settled?(sid: string): void;
  warn(msg: string, extra?: object): void;
}

/** One `run` call: a `turn.start` and the wait for the turn that answers it. */
interface Run {
  id: string;
  input: WireTurnInput;
  sink: TurnSink;
  signal: AbortSignal;
  /** The `turn.start` went out at least once. */
  sent: boolean;
  /** The host said which turn this start is part of (`turn.begin` or `turn.merged` with its id). */
  answered: boolean;
  /** How often the host went away before it answered. */
  lost: number;
  resolve(): void;
  reject(e: unknown): void;
}

interface OpenTurn extends TurnHandle {
  /** The run whose turn of the sessions module this is; null for a turn the engine started or one that was re-opened. */
  run: Run | null;
}

interface Port {
  turn: OpenTurn | null;
  run: Run | null;
  /** Requests of the host by id: under way, or answered (the answer is kept in case it has to be sent again). */
  reqs: Map<number, 'pending' | ResFrame>;
  /** The user stopped the turn: said again after a reconnect, until the turn is over. */
  interrupt: boolean;
  /** How much of the streaming message was passed on, to add only the rest after a reconnect. */
  streamed: { id: string; text: number; thinking: number } | null;
  /** The last `hello.ok`, until its backlog is in. */
  hello: HelloOkFrame | null;
  /** The host ended the last turn because it stopped itself: once it is gone the turn counts as interrupted. */
  cut: boolean;
}

const NOT_RUNNING = { canRewind: false, error: 'Claude Code is not running for this session; send a message first' };
const MAX_LOST = 2;

export class RemoteRuntime implements Runtime {
  private deps: RemoteDeps;
  private ports = new Map<string, Port>();
  /** The daemon stops: nothing is started or continued any more. */
  private halted = false;

  constructor(deps: RemoteDeps) {
    this.deps = deps;
  }

  private port(sid: string): Port {
    let p = this.ports.get(sid);
    if (!p) {
      p = { turn: null, run: null, reqs: new Map(), interrupt: false, streamed: null, hello: null, cut: false };
      this.ports.set(sid, p);
    }
    return p;
  }

  // Runtime
  run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    const sid = input.sid;
    const port = this.port(sid);
    if (port.run) return Promise.reject(new ProtoErr('conflict', 'session is already running'));
    const { env, host, browserServer, mcpServers, computerTool, imageTool, ...wire } = input;
    return new Promise((resolve, reject) => {
      const run: Run = {
        id: randomUUID(),
        // the host can only offer the browser when this daemon has one to do the work
        input: {
          ...wire,
          browser: wire.browser && browserServer !== undefined,
          computer: wire.computer === true && computerTool !== undefined,
          drawing: wire.drawing === true && imageTool !== undefined,
          // Claude Code keeps its own transcript; the others only read the history to prime a new thread, and in full it would not fit in a frame
          history: this.deps.engine(sid) === 'claude-code' ? [] : primeHistory(wire.history),
        },
        sink,
        signal,
        sent: false,
        answered: false,
        lost: 0,
        resolve,
        reject,
      };
      port.run = run;
      signal.addEventListener(
        'abort',
        () => {
          if (port.run === run) this.interrupt(sid);
        },
        { once: true },
      );
      void this.launch(sid, run);
    });
  }

  /** Gets the session a host and sends it the run's `turn.start`. */
  private async launch(sid: string, run: Run): Promise<void> {
    const port = this.port(sid);
    try {
      await this.deps.links.ensure(sid, this.deps.engine(sid), !port.turn && !this.deps.tasksRunning(sid));
    } catch (e) {
      if (port.run !== run || run.answered) return;
      port.run = null;
      if (port.turn?.run === run) port.turn = null;
      run.reject(e);
      return;
    }
    if (port.run !== run || this.halted) return;
    if (run.signal.aborted && !run.answered && !port.turn) {
      // stopped before the host heard of it
      port.run = null;
      run.resolve();
      return;
    }
    run.sent = true;
    this.deps.links.send(sid, { t: 'turn.start', id: run.id, input: run.input });
  }

  private interrupt(sid: string): void {
    if (this.halted) return;
    this.port(sid).interrupt = true;
    this.deps.links.send(sid, { t: 'turn.interrupt' });
  }

  private async ask<M extends CallMethod>(sid: string, method: M, params: CallParams[M]): Promise<CallResults[M] | undefined> {
    if (!this.deps.links.has(sid)) return undefined;
    return this.deps.links.call(sid, method, params);
  }

  async inject(sid: string, prompt: string, images?: ImageData[], messageId?: string): Promise<boolean> {
    try {
      return (
        (await this.ask(sid, 'inject', { prompt, ...(images?.length ? { images } : {}), ...(messageId ? { messageId } : {}) })) ?? false
      );
    } catch {
      return false;
    }
  }

  async rewind(sid: string, messageId: string, dryRun: boolean): Promise<CallResults['rewind']> {
    if (this.deps.engine(sid) !== 'claude-code') throw new ProtoErr('bad_request', 'rewind is only available for Claude Code sessions');
    try {
      return (await this.ask(sid, 'rewind', { messageId, dryRun })) ?? NOT_RUNNING;
    } catch (e) {
      return { canRewind: false, error: errText(e) };
    }
  }

  async mcp(sid: string): Promise<CallResults['mcp']> {
    try {
      return (await this.ask(sid, 'mcp', {})) ?? null;
    } catch {
      return null;
    }
  }

  async commands(sid: string): Promise<CallResults['commands']> {
    try {
      return (await this.ask(sid, 'commands', {})) ?? null;
    } catch {
      return null;
    }
  }

  async mcpToggle(sid: string, name: string, enabled: boolean): Promise<boolean> {
    try {
      return (await this.ask(sid, 'mcpToggle', { name, enabled })) ?? false;
    } catch {
      return false;
    }
  }

  async configure(sid: string, c: { model?: string; permissionMode?: PermissionMode }): Promise<void> {
    // a turn.start that waits for its host carries the new settings; Codex keeps the mode a turn began with
    const run = this.ports.get(sid)?.run;
    if (run && !run.sent && this.deps.engine(sid) !== 'codex') {
      if (c.model) run.input.model = c.model;
      if (c.permissionMode) run.input.permissionMode = c.permissionMode;
    }
    try {
      await this.ask(sid, 'configure', c);
    } catch (e) {
      this.deps.warn('could not pass a setting on to the session host', { session: sid, error: errText(e) });
    }
  }

  close(sid: string): void {
    this.ask(sid, 'close', {}).catch(() => {
      /* a host that cannot be reached has no connection to keep its engine for */
    });
  }

  /** The controls of the engine's process in the host, as the sessions module keeps them. */
  private control(sid: string): { stopTask(taskId: string): Promise<void>; close(): void } {
    return {
      stopTask: async (taskId) => {
        await this.deps.links.call(sid, 'stopTask', { taskId });
      },
      close: () => this.close(sid),
    };
  }

  // what the host says
  private open(sid: string, handle: TurnHandle, run: Run | null): void {
    const port = this.port(sid);
    const turn: OpenTurn = { ...handle, run };
    port.turn = turn;
    if (run) return; // its signal is watched since `run`
    handle.signal.addEventListener(
      'abort',
      () => {
        if (port.turn === turn) this.interrupt(sid);
      },
      { once: true },
    );
  }

  private openFor(sid: string, run: Run): void {
    this.open(sid, { sink: run.sink, signal: run.signal, end: (err) => this.deps.settle(sid, err) }, run);
  }

  /** The previous daemon left while a turn was open in this session's host: re-opens it, before the host is asked what happened since. */
  adopt(sid: string): void {
    if (this.port(sid).turn) return;
    const handle = this.deps.resume(sid);
    if (handle) this.open(sid, handle, null);
  }

  /** One durable event of the host. The caller applies each exactly once, in order, inside a database transaction. */
  event(sid: string, ev: HostEvent): void {
    const port = this.port(sid);
    switch (ev.t) {
      case 'turn.begin': {
        const run = port.run;
        const mine = run !== null && ev.start === run.id;
        if (run && mine) run.answered = true;
        // a turn the engine began while a start was on its way runs under that start's turn: the session has only one
        if (run && (mine || !port.turn)) this.openFor(sid, run);
        else if (!port.turn) {
          const handle = this.deps.sessionHost(sid).autoTurn();
          if (handle) this.open(sid, handle, null);
        }
        return;
      }
      case 'turn.merged':
        if (port.run && ev.start === port.run.id) port.run.answered = true;
        return;
      case 'turn.end': {
        const turn = port.turn;
        const run = port.run;
        port.cut = ev.cut === true && !(turn ?? run)?.signal.aborted;
        port.turn = null;
        // a request still under way may be a background task's, which outlives the turn and must still get its answer
        for (const [id, state] of port.reqs) if (state !== 'pending') port.reqs.delete(id);
        port.streamed = null;
        const err = ev.error ? new ProtoErr(ev.error.code ?? 'internal', ev.error.message) : undefined;
        if (run?.answered) {
          port.run = null;
          port.interrupt = false;
          // settled here, inside the caller's transaction, and not when the promise's waiter gets to run
          this.deps.settle(sid, err);
          run.resolve();
        } else if (turn && !turn.run) {
          port.interrupt = false;
          turn.end(err);
        }
        // else: the engine's own turn ended and the start still waits for its turn
        return;
      }
      case 'message':
        port.turn?.sink.message(ev.parts, ev.model, ev.id);
        if (port.streamed && (ev.id === undefined || ev.id === port.streamed.id)) port.streamed = null;
        return;
      case 'tool':
        port.turn?.sink.tool(ev.part);
        return;
      case 'usage':
        port.turn?.sink.usage(ev.usage);
        return;
      case 'sdkSession':
        port.turn?.sink.sdkSession(ev.id);
        return;
      case 'rateLimit':
        port.turn?.sink.rateLimit(ev.info);
        return;
      case 'limit':
        port.turn?.sink.limit(ev.message);
        return;
      case 'models':
        port.turn?.sink.models(ev.options);
        return;
      case 'compacting':
        port.turn?.sink.compacting?.();
        return;
      case 'compacted':
        port.turn?.sink.compacted?.(ev.c);
        return;
      case 'task':
        this.deps.sessionHost(sid).task(ev.task);
        return;
      case 'part':
        this.deps.sessionHost(sid).part(ev.part);
        return;
      case 'goal':
        this.deps.sessionHost(sid).goal?.(ev.goal);
        return;
      case 'modelSwitched':
        this.deps.sessionHost(sid).modelSwitched?.(ev.sw);
        return;
      case 'process':
        this.deps.sessionHost(sid).process(ev.alive ? this.control(sid) : null);
        return;
    }
  }

  delta(sid: string, frame: DeltaFrame): void {
    const port = this.ports.get(sid);
    if (!port?.turn) return;
    if (port.streamed?.id !== frame.messageId) port.streamed = { id: frame.messageId, text: 0, thinking: 0 };
    port.streamed[frame.part] += frame.text.length;
    port.turn.sink.delta(frame.messageId, frame.part, frame.text);
  }

  /** A request of the host. It asks again after every reconnect, under the same id: the work is done once. */
  request(sid: string, frame: ReqFrame): void {
    const port = this.port(sid);
    const known = port.reqs.get(frame.id);
    if (known === 'pending') return;
    if (known) {
      this.deps.links.send(sid, known);
      return;
    }
    port.reqs.set(frame.id, 'pending');
    const answer = (res: ResFrame) => {
      if (port.reqs.get(frame.id) !== 'pending') return;
      port.reqs.set(frame.id, res);
      this.deps.links.send(sid, res);
    };
    const ok = (result: unknown) => answer({ t: 'res', id: frame.id, ok: true, result });
    const failed = (e: unknown) => answer({ t: 'res', id: frame.id, ok: false, error: wireError(e) });
    switch (frame.method) {
      case 'approval':
        if (port.turn) port.turn.sink.approval(frame.params).then(ok, failed);
        else ok({ allow: false });
        return;
      case 'env':
        // inside a promise chain: a profile that is gone throws before there is a promise
        Promise.resolve()
          .then(() => this.deps.env(sid))
          .then(ok, failed);
        return;
      case 'mcp':
        Promise.resolve()
          .then(() => this.deps.mcp(sid))
          .then(ok, failed);
        return;
      case 'browser.tool': {
        const { name, args } = frame.params;
        Promise.resolve()
          .then(() => this.deps.browserTool(sid, name, args))
          .then(ok, failed);
        return;
      }
      case 'computer.tool': {
        const { name, args } = frame.params;
        Promise.resolve()
          .then(() => this.deps.computerTool(sid, name, args))
          .then(ok, failed);
        return;
      }
      case 'image.tool': {
        const { name, args } = frame.params;
        Promise.resolve()
          .then(() => this.deps.imageTool(sid, name, args))
          .then(ok, failed);
        return;
      }
    }
  }

  /** The host answered `hello`. `boot`: it was started by an earlier daemon, so what it holds in memory is news here. */
  connected(sid: string, hello: HelloOkFrame, boot: boolean): void {
    const port = this.port(sid);
    port.hello = hello;
    if (boot) {
      const host = this.deps.sessionHost(sid);
      for (const task of hello.snapshot.tasks) host.task(task);
      if (hello.snapshot.goal) host.goal?.(hello.snapshot.goal);
      if (hello.snapshot.processAlive) host.process(this.control(sid));
    }
    const run = port.run;
    // what was sent into a connection that broke may not have arrived; the host knows a start by its id
    if (run?.sent && !run.answered) this.deps.links.send(sid, { t: 'turn.start', id: run.id, input: run.input });
    if (port.interrupt && (port.turn || run)) this.deps.links.send(sid, { t: 'turn.interrupt' });
  }

  /** The events from before the last `hello` are in: the picture of the host is complete again. */
  caughtUp(sid: string): void {
    const port = this.ports.get(sid);
    const hello = port?.hello;
    if (!port || !hello) return;
    port.hello = null;
    const open = hello.snapshot.openMessage;
    if (open && port.turn) {
      // streamed text is not sent twice by the host: what this daemon has not passed on is added in one piece
      const had = port.streamed?.id === open.id ? port.streamed : { text: 0, thinking: 0 };
      for (const part of ['thinking', 'text'] as const) {
        const rest = open[part].slice(had[part]);
        if (rest) this.delta(sid, { t: 'delta', messageId: open.id, part, text: rest });
      }
    }
    this.deps.settled?.(sid);
  }

  /** The session's host is gone for good, and what it left behind has been applied. */
  gone(sid: string): void {
    const port = this.ports.get(sid);
    if (!port) return;
    const turn = port.turn;
    const run = port.run;
    port.turn = null;
    port.reqs.clear();
    port.streamed = null;
    port.hello = null;
    const cut = port.cut;
    port.cut = false;
    if (!this.halted) this.deps.sessionHost(sid).process(null);
    if (turn || run?.answered) {
      // a turn died with its host
      const stopped = (turn ?? run)?.signal.aborted ?? false;
      port.run = null;
      port.interrupt = false;
      if (run) {
        this.deps.settle(sid);
        run.resolve();
      } else turn?.end();
      if (!stopped && !this.halted) this.deps.interrupted(sid);
    } else if (run) {
      // the host went before it took the start (it had nothing to do and was leaving): another one gets it
      if (this.halted || run.signal.aborted) {
        port.run = null;
        run.resolve();
      } else if (++run.lost > MAX_LOST) {
        port.run = null;
        run.reject(new ProtoErr('unavailable', 'the session host stopped before the turn could start'));
      } else {
        run.sent = false;
        void this.launch(sid, run);
      }
    } else if (cut && !this.halted) this.deps.interrupted(sid);
    if (!this.halted) this.deps.settled?.(sid);
  }

  /** 'detach': the hosts and their turns go on, so every turn ends here without a word to the host. 'stop': the hosts are told to stop and their last events still come in. */
  halt(mode: 'stop' | 'detach'): void {
    this.halted = true;
    if (mode === 'stop') return;
    for (const [sid, port] of this.ports) {
      const turn = port.turn;
      const run = port.run;
      port.turn = null;
      port.run = null;
      if (run) {
        this.deps.settle(sid);
        run.resolve();
      } else turn?.end();
    }
  }

  forget(sid: string): void {
    this.ports.delete(sid);
  }
}
