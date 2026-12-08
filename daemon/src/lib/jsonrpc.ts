// Newline-delimited JSON-RPC over a child process's stdio, for agent CLIs (Codex app-server, ACP agents).
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { errText } from './errors.ts';
import { isRecord } from './guards.ts';

/** One line on the wire: a request or notification (method), or the answer to one of ours (result / error). */
interface RpcMessage {
  id?: number | string | null;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export interface RpcHandlers {
  /** `params` comes straight from the agent: each runtime describes the shapes it reads. Throwing ends the connection with that error. */
  notification?(method: string, params: unknown): void;
  /** A request from the agent. Throw an RpcError to answer with an error. */
  request?(method: string, params: unknown): Promise<unknown>;
  exit?(error: Error): void;
}

export interface RpcSpawn {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  /** ACP wants the "jsonrpc":"2.0" member, the Codex app-server leaves it out. */
  jsonrpc: boolean;
}

const MAX_LINE = 16 * 1024 * 1024;

export class RpcPeer {
  private child: ChildProcessWithoutNullStreams;
  private buffer = '';
  private stderrTail = '';
  private nextId = 1;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> | null }>();
  private jsonrpc: boolean;
  private handlers: RpcHandlers;
  closed = false;

  constructor(options: RpcSpawn, handlers: RpcHandlers) {
    this.jsonrpc = options.jsonrpc;
    this.handlers = handlers;
    this.child = spawn(options.command, options.args, { env: options.env, cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (d: string) => this.read(d));
    this.child.stderr.on('data', (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-2000);
    });
    this.child.stdin.on('error', () => {
      /* reported through exit */
    });
    this.child.on('error', (e) => this.finish(new Error(`could not start ${options.command}: ${e.message}`)));
    this.child.on('close', (code) =>
      this.finish(
        new Error(`agent process ended (${code ?? 'signal'})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-500)}` : ''}`),
      ),
    );
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE) {
      this.close();
      return;
    }
    for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      } // agents may print notices on stdout
      if (isRecord(message)) this.dispatch(message);
      if (this.closed) return; // a handler ended the connection
    }
  }

  private dispatch(m: RpcMessage): void {
    if (typeof m.method === 'string') {
      const { method, id } = m;
      if (id === undefined || id === null) {
        // called from the stdout listener: an exception here would be uncaught and end the daemon
        try {
          this.handlers.notification?.(method, m.params ?? {});
        } catch (e) {
          this.fail(e);
        }
        return;
      }
      const request = this.handlers.request;
      const answer = request
        ? new Promise((resolve) => resolve(request(method, m.params ?? {})))
        : Promise.reject(new RpcError(-32601, `method not supported: ${method}`));
      answer
        .then((result) => this.write({ id, result: result ?? {} }))
        // also reached when the result cannot be written as JSON
        .catch((e: unknown) => this.write({ id, error: { code: e instanceof RpcError ? e.code : -32603, message: errText(e) } }));
      return;
    }
    if (typeof m.id !== 'number') return;
    const waiting = this.pending.get(m.id);
    if (!waiting) return;
    this.pending.delete(m.id);
    if (waiting.timer) clearTimeout(waiting.timer);
    if (m.error) waiting.reject(new RpcError(m.error.code ?? -32603, m.error.message ?? 'agent error', m.error.data));
    else waiting.resolve(m.result);
  }

  private write(message: object): void {
    if (this.closed) return;
    this.child.stdin.write(`${JSON.stringify(this.jsonrpc ? { jsonrpc: '2.0', ...message } : message)}\n`);
  }

  /** `timeoutMs` 0 waits as long as the process lives (turns). The answer comes straight from the agent: the caller checks its shape. */
  request(method: string, params: object = {}, timeoutMs = 30_000): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('agent process ended'));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`${method} did not answer in time`));
            }, timeoutMs)
          : null;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: object = {}): void {
    this.write({ method, params });
  }

  private finish(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    try {
      this.handlers.exit?.(error);
    } catch {
      /* already the last word on this connection: there is nowhere left to report to */
    }
  }

  /** A swallowed handler error could leave a turn waiting forever, so the connection ends with that error. */
  private fail(e: unknown): void {
    this.end(e instanceof Error ? e : new Error(errText(e)));
  }

  close(): void {
    this.end(new Error('agent process closed'));
  }

  private end(error: Error): void {
    this.finish(error);
    this.child.stdin?.end();
    this.child.kill();
    const hard = setTimeout(() => this.child.kill('SIGKILL'), 2000);
    hard.unref?.();
    this.child.once('close', () => clearTimeout(hard));
  }
}
