import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ErrorCode, EventFrameOf, EventName, EventPayloads, OpName, OpResults, Scope } from '../../../protocol/index.ts';
import type { Schema } from '../../../protocol/schema.ts';
import { errText } from '../lib/errors.ts';
import { PACKAGE_VERSION } from '../lib/package.ts';
import { defaultUpdateEnv, type UpdateEnv } from '../lib/updater.ts';
import type { Engines } from '../sessions/engines.ts';
import type { Config } from './config.ts';
import type { DB } from './db.ts';
import type { Secrets } from './secrets.ts';
import type { Services } from './services.ts';

/** Error a handler throws to send a typed protocol error to the client. */
export class ProtoErr extends Error {
  code: ErrorCode;
  details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export interface Client {
  id: string;
  scopes: Set<Scope>;
  /** The code session a client of the session tools acts for (see core/token.ts `toolToken`). */
  session?: string;
  /** The signed-in device whose token this client used (modules/devices.ts). */
  device?: string;
  /** Reached through a proxy such as Tailscale Serve or Funnel, not straight from this machine (core/server.ts `isRemote`). */
  remote?: boolean;
  /** Signed in with the main token. */
  main?: boolean;
  send(frame: object): void;
}

export interface HandlerCtx {
  app: App;
  client: Client;
}

/** An op a module registers: every name in the contract except `hello`, which the server answers itself. */
export type ModuleOp = Exclude<OpName, 'hello'>;

/** `R` is what the handler answers with: `app.op` fixes it to the contract's result of the op (protocol/ops.ts). */
export interface OpDef<P = Record<string, unknown>, R = unknown> {
  scope: Scope; // required scope ('admin' always passes)
  params?: Schema; // validated before handler runs; default: empty object
  audit?: boolean | ((p: P) => string); // write an audit entry (summary fn must not include secrets/content)
  handler(params: P, ctx: HandlerCtx): Promise<R> | R;
}

export function eventFrame<K extends EventName>(ev: K, data: EventPayloads[K]): EventFrameOf<K> {
  return { ev, ...data };
}

export interface Module {
  name: string;
  /** State a module needs lives in this call's closure (or on `app`), never at file level: tests run several daemons in one process. Cleanup goes through `app.onStop`. */
  init(app: App): void | Promise<void>;
}

/** 'stop' is for good (SIGINT: Ctrl-C, `ezai service uninstall`). 'detach' (SIGTERM, an update, a crash) leaves what can outlive the daemon process running for the next start. */
export type StopMode = 'stop' | 'detach';

export interface Logger {
  info(msg: string, extra?: object): void;
  warn(msg: string, extra?: object): void;
  error(msg: string, extra?: object): void;
}

export class App {
  config: Config;
  db: DB;
  secrets: Secrets;
  log: Logger;
  /** How sessions reach Claude Code and Ollama (see sessions/engines.ts). */
  engines: Engines;
  ops = new Map<string, OpDef>();
  clients = new Set<Client>();
  /** Internal bus between modules (not sent to clients). */
  bus = new EventEmitter();
  /** Shared services modules expose to each other, e.g. app.services.sessions (absent until its module has run init). */
  services: Partial<Services> = {};
  version = PACKAGE_VERSION;
  /** The git commit of the code being served: HEAD when the daemon started, moved on by an update that needed no restart. Null outside a git checkout. */
  rev: string | null = null;
  /** How the update module reaches git, npm and the supervisor (see lib/updater.ts). */
  update: UpdateEnv;
  /** The script a session host is started with, when code engines run in a process of their own that outlives this daemon. */
  sessionHosts: { entry: string } | null = null;
  /** Signs the tokens of the session tools; startDaemon reads the home's key here, so they hold across restarts and follow a rotation. */
  toolKey: () => Buffer = (
    (key) => () =>
      key
  )(randomBytes(32));
  /** Ties device tokens to the main token as it is now (core/token.ts `tokenEpoch`); startDaemon follows the token file. */
  tokenEpoch: () => string = (
    (epoch) => () =>
      epoch
  )(randomBytes(8).toString('hex'));
  /** The port the server listens on, once it does (`server.listening` on the bus); differs from `config.port` with `--port` or port 0. */
  port: number | null = null;
  private taps: Array<(ev: EventName, data: unknown) => void> = [];
  private startHooks: Array<() => void | Promise<void>> = [];
  private stopHooks: Array<(mode: StopMode) => void | Promise<void>> = [];
  /** How long one stop hook gets: more than the slowest honest one (the session hosts get 5 s to stop), less than whoever waits for the daemon to exit. */
  stopHookMs = 8000;

  constructor(config: Config, db: DB, secrets: Secrets, log: Logger, engines: Engines, update: UpdateEnv = defaultUpdateEnv()) {
    this.config = config;
    this.db = db;
    this.secrets = secrets;
    this.log = log;
    this.engines = engines;
    this.update = update;
    this.bus.setMaxListeners(100);
  }

  /** `def.params` is the schema that guarantees `P` before the handler runs; the result is checked against `OpResults[K]`. */
  op<K extends ModuleOp, P>(name: K, def: OpDef<P, OpResults[K]>): void {
    if (this.ops.has(name)) throw new Error(`duplicate op ${name}`);
    // stored without `P`: the server validates the params against `def.params` before it calls the handler
    const checked = (params: Record<string, unknown>) => params as P;
    const audit = def.audit;
    this.ops.set(name, {
      scope: def.scope,
      params: def.params,
      audit: typeof audit === 'function' ? (params) => audit(checked(params)) : audit,
      handler: (params, ctx) => def.handler(checked(params), ctx),
    });
  }

  /** Broadcasts to every authenticated client that holds `scope` (or admin). */
  emit<K extends EventName>(ev: K, data: EventPayloads[K], scope: Scope = 'sessions'): void {
    const frame = eventFrame(ev, data);
    for (const c of this.clients) if (c.scopes.has('admin') || c.scopes.has(scope)) c.send(frame);
    for (const tap of this.taps) {
      try {
        tap(ev, data);
      } catch (e) {
        this.log.warn('a listener on the events failed', { ev, error: errText(e) });
      }
    }
  }

  /** Follows every event that is broadcast, for a module that keeps a picture of the others (the master's overview). */
  tap(fn: (ev: EventName, data: unknown) => void): void {
    this.taps.push(fn);
  }

  /** Sends an event to one client only (e.g. the one that started a sign-in). */
  emitTo<K extends EventName>(client: Client, ev: K, data: EventPayloads[K]): void {
    client.send(eventFrame(ev, data));
  }

  /** Replaced by the audit module. */
  audit: (entry: { clientId: string; op: string; profileId?: string | null; summary: string }) => void = () => {};

  /** A service that has to be there; throws a clear error when its module is not loaded (or loaded too late). */
  service<K extends keyof Services>(name: K): Services[K] {
    const s = this.services[name];
    if (!s) throw new Error(`service ${name} is not available: its module is not loaded yet`);
    return s;
  }

  /** Registers work that needs every module to be there: it runs once, after the last `init`, before clients can connect. */
  onStart(hook: () => void | Promise<void>): void {
    this.startHooks.push(hook);
  }

  async start(): Promise<void> {
    for (const hook of this.startHooks.splice(0)) await hook();
  }

  /** Registers cleanup for what a module started in its init (timers, child processes, connections). The hook is told why the daemon stops. */
  onStop(hook: (mode: StopMode) => void | Promise<void>): void {
    this.stopHooks.push(hook);
  }

  /** Runs the cleanup hooks last registered first. Never rejects or waits forever, because the caller goes on to close the server and the database. */
  async stop(mode: StopMode = 'stop'): Promise<void> {
    for (const hook of this.stopHooks.splice(0).reverse()) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), this.stopHookMs);
      });
      try {
        // the async wrapper turns a hook that throws right away into a rejection
        const first = await Promise.race([(async () => hook(mode))(), late]);
        if (first === 'late') this.log.error(`a stop hook did not finish within ${this.stopHookMs} ms, going on without it`);
      } catch (e) {
        this.log.error('a stop hook failed', { error: errText(e) });
      } finally {
        clearTimeout(timer);
      }
    }
  }

  newId(): string {
    return randomUUID();
  }
}

export const consoleLogger: Logger = {
  info: (m, e) => console.log(`[ezai] ${m}`, e ?? ''),
  warn: (m, e) => console.warn(`[ezai] ${m}`, e ?? ''),
  error: (m, e) => console.error(`[ezai] ${m}`, e ?? ''),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
