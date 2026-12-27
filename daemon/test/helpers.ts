// Test harness: isolated EZAI_HOME, file-backed secrets, random port, small WS client.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import type { ErrorCode, EventFrameOf, EventName, MessagePart, OpName, OpResults, ProtoError } from '../../protocol/index.ts';

export interface TestDaemon {
  url: string;
  wsUrl: string;
  token: string;
  home: string;
  port: number;
  app: import('../src/core/app.ts').App;
  /** 'detach' keeps the home for the daemon a test starts on it next (`opts.home`); `keepHome` keeps it after a 'stop' as well. */
  stop(mode?: import('../src/core/app.ts').StopMode, keepHome?: boolean): Promise<void>;
}

/** The entry of the session hosts of a test daemon: the real host on the scripted runtime. */
export const TEST_HOST_ENTRY = fileURLToPath(new URL('./fakes/host-main.ts', import.meta.url));

/** The homes a test left behind with 'detach'; their session hosts are detached processes that outlive a failed test. */
const keptHomes = new Set<string>();

/** The pids of the session hosts a home knows, read from its database. */
export function sessionHostPids(home: string): number[] {
  const file = join(home, 'ezai.db');
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file);
  try {
    return db
      .prepare('SELECT pid FROM session_hosts')
      .all()
      .map((r) => Number(r.pid));
  } catch {
    return []; // a daemon without the sessions module
  } finally {
    db.close();
  }
}

/** For `after()` of a test file with session hosts: kills every host of the homes these tests used, and removes the homes. */
export function killSessionHosts(...homes: string[]): void {
  for (const home of [...keptHomes, ...homes]) {
    for (const pid of sessionHostPids(home)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    // a process killed a moment ago may still be writing its last files
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  keptHomes.clear();
}

const tempDirs: string[] = [];
// at exit, after every hook of the test file: what used a folder (a browser, a daemon) is closed by then
process.on('exit', () => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh folder under the temp dir that is removed when the process of the test file ends. */
export function tempDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ezai-${name}-`));
  tempDirs.push(dir);
  return dir;
}

/** Rejects when `p` has not settled after `ms`, so a regression fails the test instead of hanging it. */
export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** A loopback port nothing listens on (1 is privileged), so a test reaches no local model server by accident. */
export const NO_OLLAMA_URL = 'http://127.0.0.1:1';

let fakes: { chat?: boolean } | undefined;

/** Call at the top of a test file: every daemon startTestDaemon starts from then on runs on the stand-ins in ./fakes. With `chat`, chat sessions echo instead of calling Ollama. */
export function useFakeEngines(opts: { chat?: boolean } = {}): void {
  fakes = opts;
}

/**
 * Starts a daemon in a fresh temp home with file-backed secrets; `configure` may change the config before the start.
 * `home` starts on the home of a daemon that was stopped with 'detach'. With `sessionHosts` the test file kills the
 * hosts in `after()`. `rev` is the commit the daemon believes it runs; update commands go to a scripted git. `engines`
 * replaces single engines of the stand-ins.
 */
export async function startTestDaemon(
  configure?: (c: import('../src/core/config.ts').Config) => void,
  opts: {
    modules?: import('../src/core/app.ts').Module[];
    home?: string;
    sessionHosts?: boolean | { entry: string };
    rev?: string;
    engines?: Partial<import('../src/sessions/engines.ts').Engines>;
  } = {},
): Promise<TestDaemon> {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'ezai-test-'));
  process.env.EZAI_HOME = home;
  process.env.EZAI_SECRETS = 'file';
  // never the Tailscale of this machine: a test that wants one sets the stand-in first
  process.env.EZAI_TAILSCALE ??= join(home, 'no-tailscale');
  // nor its whisper.cpp and ffmpeg: the stand-ins come with the fake engines
  process.env.EZAI_WHISPER_BIN ??= join(home, 'no-whisper');
  process.env.EZAI_FFMPEG_BIN ??= join(home, 'no-ffmpeg');
  const { defaultConfig, loadConfig, saveConfig } = await import('../src/core/config.ts');
  const { startDaemon } = await import('../src/daemon.ts');
  const { silentLogger } = await import('../src/core/app.ts');
  const { fakeGit } = await import('./fakes/fake-git.ts');
  const config = opts.home ? loadConfig() : defaultConfig(0);
  if (!opts.home) {
    config.fileRoots = [home];
    config.claudeConfigDir = join(home, 'claude');
    // never an Ollama that happens to run on this machine; tests that need one start a stub
    config.ollamaUrl = NO_OLLAMA_URL;
  }
  configure?.(config);
  saveConfig(config);
  const { fakeMac } = await import('./fakes/fake-registry.ts');
  const engines = {
    // never the real Ollama registry, Claude model catalog or this machine's hardware
    modelRegistry: 'http://127.0.0.1:9',
    claudeCatalog: 'http://127.0.0.1:9',
    hardware: async () => fakeMac(32),
    // never Hugging Face
    whisper: { url: 'http://127.0.0.1:9', models: [] },
    images: { hub: 'http://127.0.0.1:9', families: [], build: null },
    // never this machine's screen, mouse or keyboard
    computer: (await import('./fakes/fake-computer.ts')).fakeComputer(),
    // nor its speech recogniser
    liveSpeech: null,
    ...(fakes ? (await import('./fakes/index.ts')).fakeEngines(fakes) : {}),
    ...opts.engines,
  };
  const d = await startDaemon({
    config,
    port: 0,
    logger: silentLogger,
    modules: opts.modules,
    engines,
    update: { run: fakeGit({ head: opts.rev }).run, root: home },
    ...(opts.sessionHosts ? { sessionHosts: opts.sessionHosts === true ? { entry: TEST_HOST_ENTRY } : opts.sessionHosts } : {}),
  });
  return {
    url: d.url,
    wsUrl: `ws://127.0.0.1:${d.http.port}/ws`,
    token: d.token,
    home,
    port: d.http.port,
    app: d.app,
    async stop(mode = 'stop', keepHome = false) {
      await d.stop(mode);
      if (mode === 'detach' || keepHome) keptHomes.add(home);
      else if (opts.sessionHosts || opts.home) killSessionHosts(home);
      else rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Any event frame the tests know about, discriminated by `ev`. */
export type TestEvent = { [K in EventName]: EventFrameOf<K> }[EventName];
export type EventOf<K extends EventName> = Extract<TestEvent, { ev: K }>;

/** A reply frame as it came over the wire: `result` when ok, `error` otherwise. */
export interface RawReply {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: ProtoError;
}

export class RequestError extends Error {
  code: ErrorCode;
  constructor(op: string, error: ProtoError) {
    super(`${op}: ${error.code}: ${error.message}`);
    this.code = error.code;
  }
}

/** For values a test cannot go on without. */
export function must<T>(value: T | null | undefined, what = 'value'): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}, got ${value}`);
  return value;
}

/** A value the contract leaves `unknown` (a tool's input), as the object a test expects it to be. */
export function record(value: unknown, what = 'object'): Record<string, unknown> {
  if (!isObject(value)) throw new Error(`expected ${what}, got ${typeof value}`);
  return value;
}

export type ToolUsePart = Extract<MessagePart, { type: 'tool_use' }>;
export type ToolResultPart = Extract<MessagePart, { type: 'tool_result' }>;
export const isToolUse = (p: MessagePart): p is ToolUsePart => p.type === 'tool_use';
export const isToolResult = (p: MessagePart): p is ToolResultPart => p.type === 'tool_result';

/** Text of a message part ('' for parts that carry no text). */
export function partText(part: MessagePart | undefined): string {
  return part && (part.type === 'text' || part.type === 'thinking') ? part.text : '';
}

export interface TestClient {
  ws: WebSocket;
  events: TestEvent[];
  /** Rejects with a RequestError. */
  request<K extends OpName>(op: K, params?: object): Promise<OpResults[K]>;
  /** Resolves with the raw reply frame, ok or error. */
  raw(op: string, params?: object): Promise<RawReply>;
  /** The events stay in the buffer. */
  eventsOf<K extends EventName>(ev: K, pred?: (e: EventOf<K>) => boolean): EventOf<K>[];
  waitEvent<K extends EventName>(ev: K, pred?: (e: EventOf<K>) => boolean, timeoutMs?: number): Promise<EventOf<K>>;
  close(): void;
}

const isEvent = <K extends EventName>(e: TestEvent, ev: K): e is EventOf<K> => e.ev === ev;
const isObject = (f: unknown): f is Record<string, unknown> => typeof f === 'object' && f !== null;
// a reply has a numeric id, an event has a name
const isReply = (f: unknown): f is RawReply => isObject(f) && typeof f.id === 'number' && typeof f.ok === 'boolean';
const isEventFrame = (f: unknown): f is TestEvent => isObject(f) && typeof f.ev === 'string';

export function connect(
  td: Pick<TestDaemon, 'wsUrl' | 'token'>,
  opts: { token?: string; origin?: string; skipAuth?: boolean } = {},
): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(td.wsUrl, { headers: opts.origin ? { origin: opts.origin } : {} });
    const events: TestEvent[] = [];
    const pending = new Map<number, (f: RawReply) => void>();
    /** `take` resolves the waiter and returns true when the event is the one it waits for. */
    const waiters: Array<(e: TestEvent) => boolean> = [];
    let nextId = 1;
    const raw = (op: string, params: object = {}): Promise<RawReply> => {
      const id = nextId++;
      return new Promise((res) => {
        pending.set(id, res);
        ws.send(JSON.stringify({ id, op, params }));
      });
    };
    // the one place where a wire value gets its type: the op's result in the contract
    async function request<K extends OpName>(op: K, params: object = {}): Promise<OpResults[K]> {
      const f = await raw(op, params);
      if (!f.ok) throw new RequestError(op, f.error ?? { code: 'internal', message: 'error frame without error' });
      return f.result as OpResults[K];
    }
    const client: TestClient = {
      ws,
      events,
      raw,
      request,
      eventsOf<K extends EventName>(ev: K, pred: (e: EventOf<K>) => boolean = () => true) {
        return events.filter((e): e is EventOf<K> => isEvent(e, ev) && pred(e));
      },
      waitEvent<K extends EventName>(ev: K, pred: (e: EventOf<K>) => boolean = () => true, timeoutMs = 10_000) {
        const found = events.find((e): e is EventOf<K> => isEvent(e, ev) && pred(e));
        if (found) {
          events.splice(events.indexOf(found), 1);
          return Promise.resolve(found);
        }
        return new Promise<EventOf<K>>((res, rej) => {
          const t = setTimeout(() => rej(new Error(`timeout waiting for ${ev}`)), timeoutMs);
          waiters.push((e) => {
            if (!isEvent(e, ev) || !pred(e)) return false;
            clearTimeout(t);
            res(e);
            return true;
          });
        });
      },
      close() {
        ws.close();
      },
    };
    ws.on('message', (data) => {
      const f: unknown = JSON.parse(String(data));
      if (isReply(f)) {
        const reply = pending.get(f.id);
        if (reply) {
          pending.delete(f.id);
          reply(f);
          return;
        }
      }
      if (!isEventFrame(f)) return;
      if (f.ev === 'auth.ok' && !opts.skipAuth) {
        resolve(client);
      }
      const w = waiters.findIndex((take) => take(f));
      if (w >= 0) waiters.splice(w, 1);
      else events.push(f);
    });
    ws.on('open', () => {
      if (opts.skipAuth) resolve(client);
      else ws.send(JSON.stringify({ op: 'auth', token: opts.token ?? td.token }));
    });
    ws.on('error', reject);
    ws.on('close', (code) => {
      if (!opts.skipAuth) reject(Object.assign(new Error(`closed ${code}`), { closeCode: code }));
    });
  });
}

/** Resolves with the close code of a socket, for auth tests. */
export function closeCodeOf(
  url: string,
  opts: { origin?: string; headers?: Record<string, string>; send?: object | null } = {},
): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { ...opts.headers, ...(opts.origin ? { origin: opts.origin } : {}) } });
    ws.on('open', () => {
      if (opts.send) ws.send(JSON.stringify(opts.send));
    });
    ws.on('close', (code) => resolve(code));
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => {});
  });
}
