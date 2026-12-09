// Just enough of an MCP client to check a server the user added: connect, initialize, list the tools. Turns use the engines' own clients.
import { homedir } from 'node:os';
import type { McpTestResult } from '../../../protocol/index.ts';
import { searchPath } from './bin-path.ts';
import { errText } from './errors.ts';
import { isRecord, str } from './guards.ts';
import { RpcError, RpcPeer } from './jsonrpc.ts';
import { PACKAGE_VERSION } from './package.ts';
import { sse } from './sse.ts';

/** A server as an engine gets it: with the values of its secrets. Lives only in memory and in the engine's own process. */
export type McpLaunch = McpStdioLaunch | McpRemoteLaunch;
export interface McpStdioLaunch {
  name: string;
  transport: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
}
export interface McpRemoteLaunch {
  name: string;
  transport: 'http' | 'sse';
  url: string;
  headers: Record<string, string>;
}

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'ezai', title: 'ezAI', version: PACKAGE_VERSION };
const MAX_PAGES = 20;

/** Every secret value of the server replaced, so an error a server prints never carries one to a client or a log. */
export function redact(text: string, server: McpLaunch): string {
  const values = Object.values(server.transport === 'stdio' ? server.env : server.headers).filter((v) => v.length >= 4);
  return values.reduce((t, v) => t.split(v).join('***'), text);
}

/** What a stdio server starts with when ezAI starts it itself: no shell env wholesale, the usual folders on PATH. */
export function stdioEnv(env: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = { PATH: searchPath(), HOME: homedir() };
  for (const k of ['USER', 'LOGNAME', 'LANG', 'TMPDIR', 'SHELL']) {
    const v = process.env[k];
    if (v) base[k] = v;
  }
  return { ...base, ...env };
}

type Send = (method: string, params: object) => Promise<unknown>;

async function listTools(send: Send): Promise<Pick<McpTestResult, 'serverInfo' | 'tools'>> {
  const init = await send('initialize', { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
  const info = isRecord(init) && isRecord(init.serverInfo) ? init.serverInfo : null;
  const tools: McpTestResult['tools'] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await send('tools/list', cursor ? { cursor } : {});
    for (const t of isRecord(r) && Array.isArray(r.tools) ? r.tools : []) {
      const name = isRecord(t) ? str(t.name) : undefined;
      const description = isRecord(t) ? str(t.description) : undefined;
      if (name) tools.push({ name, ...(description ? { description: description.slice(0, 500) } : {}) });
    }
    cursor = isRecord(r) ? str(r.nextCursor) : undefined;
    if (!cursor) break;
  }
  return {
    ...(info ? { serverInfo: { name: str(info.name) ?? '', version: str(info.version) ?? '' } } : {}),
    tools,
  };
}

async function viaStdio(s: McpStdioLaunch, signal: AbortSignal) {
  const peer = new RpcPeer(
    { command: s.command, args: s.args, env: stdioEnv(s.env), cwd: homedir(), jsonrpc: true },
    // a server may ask for roots or sampling: a check offers neither
    { request: async (method) => Promise.reject(new RpcError(-32601, `not supported: ${method}`)) },
  );
  const stop = () => peer.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    let initialized = false;
    return await listTools(async (method, params) => {
      if (method === 'tools/list' && !initialized) {
        peer.notify('notifications/initialized');
        initialized = true;
      }
      return peer.request(method, params, 0);
    });
  } finally {
    signal.removeEventListener('abort', stop);
    peer.close();
  }
}

function rpcResult(m: unknown, id: number): { done: boolean; value?: unknown } {
  if (!isRecord(m) || m.id !== id) return { done: false };
  if (isRecord(m.error)) throw new RpcError(Number(m.error.code ?? -32603), str(m.error.message) ?? 'server error');
  return { done: true, value: m.result };
}

/** Streamable HTTP: every message a POST, the answer as JSON or as an event stream. */
async function viaHttp(s: McpRemoteLaunch, signal: AbortSignal) {
  let session: string | null = null;
  let id = 0;
  const post = (body: object) =>
    fetch(s.url, {
      method: 'POST',
      signal,
      // a redirect would carry the stored headers (and a 307 the body) to wherever it points
      redirect: 'error',
      headers: {
        ...s.headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    });
  const send: Send = async (method, params) => {
    if (method === 'tools/list' && id === 1) {
      const n = await post({ method: 'notifications/initialized' });
      await n.body?.cancel();
    }
    const my = ++id;
    const res = await post({ id: my, method, params });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    session = res.headers.get('mcp-session-id') ?? session;
    if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      for await (const ev of sse(res)) {
        let m: unknown;
        try {
          m = JSON.parse(ev.data);
        } catch {
          continue; // a keep-alive or comment
        }
        const r = rpcResult(m, my);
        if (r.done) return r.value;
      }
      throw new Error('the server closed the stream without an answer');
    }
    const r = rpcResult(await res.json(), my);
    if (!r.done) throw new Error('the server answered something else');
    return r.value;
  };
  try {
    return await listTools(send);
  } finally {
    if (session)
      void fetch(s.url, { method: 'DELETE', redirect: 'error', headers: { ...s.headers, 'mcp-session-id': session } }).then(
        (r) => r.body?.cancel(),
        () => {},
      );
  }
}

/** The older HTTP+SSE transport: one event stream for the answers, which names the URL to post the messages to. */
async function viaSse(s: McpRemoteLaunch, signal: AbortSignal) {
  // its own controller: the stream has to close once the tools are listed, not when the whole check ends
  const stream = new AbortController();
  const stop = () => stream.abort();
  signal.addEventListener('abort', stop, { once: true });
  const res = await fetch(s.url, { signal: stream.signal, redirect: 'error', headers: { ...s.headers, accept: 'text/event-stream' } });
  if (!res.ok) {
    stop();
    throw new Error(`HTTP ${res.status}`);
  }
  const events = sse(res);
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  let ready!: (url: string) => void;
  let broken!: (e: unknown) => void;
  const opened = new Promise<string>((resolve, reject) => {
    ready = resolve;
    broken = reject;
  });
  void (async () => {
    for await (const ev of events) {
      if (ev.event === 'endpoint') {
        const at = new URL(ev.data, s.url);
        // the headers go along with every post: only to the server they were meant for
        if (at.origin !== new URL(s.url).origin) throw new Error('the server named an endpoint on another origin');
        ready(at.toString());
        continue;
      }
      let m: unknown;
      try {
        m = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (!isRecord(m) || typeof m.id !== 'number') continue;
      const w = waiting.get(m.id);
      if (!w) continue;
      waiting.delete(m.id);
      try {
        w.resolve(rpcResult(m, m.id).value);
      } catch (e) {
        w.reject(e);
      }
    }
    throw new Error('the server closed the event stream');
  })().catch((e: unknown) => {
    broken(e);
    for (const w of waiting.values()) w.reject(e);
    waiting.clear();
  });
  let id = 0;
  const post = async (body: object) => {
    const url = await opened;
    const r = await fetch(url, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: { ...s.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    });
    await r.body?.cancel();
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  };
  try {
    return await listTools(async (method, params) => {
      if (method === 'tools/list' && id === 1) await post({ method: 'notifications/initialized' });
      const my = ++id;
      const answer = new Promise<unknown>((resolve, reject) => waiting.set(my, { resolve, reject }));
      try {
        await post({ id: my, method, params });
      } catch (e) {
        // nobody awaits the answer now: closing the stream must not reject it unhandled
        waiting.delete(my);
        answer.catch(() => {});
        throw e;
      }
      return answer;
    });
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

/** Connects (or starts the program), initializes and lists the tools; gives up after `timeoutMs`. Never throws. */
export async function testMcpServer(server: McpLaunch, timeoutMs: number): Promise<McpTestResult> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const late = new Promise<never>((_, reject) => {
    ctl.signal.addEventListener('abort', () => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), {
      once: true,
    });
  });
  late.catch(() => {});
  try {
    const run =
      server.transport === 'stdio'
        ? viaStdio(server, ctl.signal)
        : server.transport === 'http'
          ? viaHttp(server, ctl.signal)
          : viaSse(server, ctl.signal);
    run.catch(() => {});
    return { ok: true, ...(await Promise.race([run, late])) };
  } catch (e) {
    return { ok: false, error: redact(errText(e), server).slice(0, 1000), tools: [] };
  } finally {
    clearTimeout(timer);
    ctl.abort();
  }
}
