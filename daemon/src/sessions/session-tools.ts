// The session tools every code session gets: an MCP server over stdio, started by the engine, that acts for that one session
// through the daemon's WebSocket with a token of its own (scope 'session-tools'). The daemon decides; this only relays.
import { createInterface } from 'node:readline';
import WebSocket from 'ws';
import type { ToolAnswer, ToolSession } from '../../../protocol/index.ts';

/** The MCP server's name, so its tools are mcp__ezai__<tool> in every engine. Reserved on the MCP servers page. */
export const SESSION_TOOLS_SERVER = 'ezai';
export const TOOLS_URL_ENV = 'EZAI_TOOLS_URL';
export const TOOLS_TOKEN_ENV = 'EZAI_TOOLS_TOKEN';

export const SESSION_TOOL_LIMITS = {
  readDefault: 20,
  readMax: 100,
  /** The text read_session answers keeps its newest part within this many characters. */
  readChars: 30_000,
  message: 100_000,
  askDefaultSec: 300,
  askMaxSec: 900,
  /** Messages (send and ask) one session may put into others per minute. */
  perMinute: 10,
  /** Messages waiting for one busy session. */
  queue: 20,
} as const;

const TOOLS = {
  list_sessions: {
    description: "List the user's ezAI sessions: id, title, account, kind (code or chat), folder and status. Yours is marked self.",
    inputSchema: { type: 'object', properties: {} },
  },
  read_session: {
    description: 'Read the latest messages of another ezAI session as text (tool calls summarized, images as placeholders).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id from list_sessions' },
        limit: { type: 'integer', minimum: 1, maximum: SESSION_TOOL_LIMITS.readMax, description: 'How many messages (default 20)' },
      },
      required: ['id'],
    },
  },
  send_to_session: {
    description:
      'Send a message to another ezAI session. It starts a new turn there, after the running one if the session is at work. Returns at once; read_session shows the reply later.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Session id from list_sessions' }, message: { type: 'string' } },
      required: ['id', 'message'],
    },
  },
  ask_session: {
    description: 'Send a message to another ezAI session and wait for the answer of the turn it starts.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id from list_sessions' },
        message: { type: 'string' },
        timeoutSec: {
          type: 'integer',
          minimum: 1,
          maximum: SESSION_TOOL_LIMITS.askMaxSec,
          description: `How long to wait (default ${SESSION_TOOL_LIMITS.askDefaultSec})`,
        },
      },
      required: ['id', 'message'],
    },
  },
} as const;

export type SessionToolName = keyof typeof TOOLS;
const NAMES = Object.keys(TOOLS);
/** The tools as an engine names them. */
export const SESSION_TOOLS = NAMES.map((n) => `mcp__${SESSION_TOOLS_SERVER}__${n}`);
/** The tools that put a message into another session; the daemon asks the user for them unless the session runs in bypass. */
export const SENDING_SESSION_TOOLS = ['send_to_session', 'ask_session'].map((n) => `mcp__${SESSION_TOOLS_SERVER}__${n}`);
export const isSessionTool = (tool: string): boolean => SESSION_TOOLS.includes(tool);

type Rpc = (op: string, params: object) => Promise<unknown>;

/** One connection to the daemon, opened at the first call and again after it closed. */
function daemonRpc(url: string, token: string): Rpc {
  let open: Promise<WebSocket> | null = null;
  let next = 1;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  const connect = () =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.on('open', () => ws.send(JSON.stringify({ op: 'auth', token })));
      ws.on('message', (data) => {
        let f: { ev?: string; id?: number; ok?: boolean; result?: unknown; error?: { message?: string } };
        try {
          f = JSON.parse(String(data));
        } catch {
          return;
        }
        if (f.ev === 'auth.ok') return resolve(ws);
        const p = typeof f.id === 'number' ? pending.get(f.id) : undefined;
        if (!p || typeof f.id !== 'number') return;
        pending.delete(f.id);
        if (f.ok) p.resolve(f.result);
        else p.reject(new Error(f.error?.message ?? 'the daemon refused'));
      });
      const gone = (why: string) => {
        open = null;
        reject(new Error(why));
        for (const p of pending.values()) p.reject(new Error(why));
        pending.clear();
      };
      ws.on('close', (code) => gone(code === 4001 ? 'ezAI refused the token of the session tools' : 'ezAI is not reachable'));
      ws.on('error', () => {});
    });
  return async (op, params) => {
    open ??= connect();
    const ws = await open;
    const id = next++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, op, params }));
    });
  };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) ? v : undefined);

function listText(sessions: ToolSession[]): string {
  if (!sessions.length) return 'No sessions.';
  return sessions
    .map(
      (s) =>
        `${s.id}  "${s.title}"  ${s.kind}, ${s.account}, ${s.status}${s.workers ? ` with ${s.workers} at work in the background` : ''}${s.folder ? `, ${s.folder}` : ''}${s.self ? '  (self: this session)' : ''}`,
    )
    .join('\n');
}

function answerText(a: ToolAnswer, timeoutSec: number): string {
  if (a.timedOut) return `No answer within ${timeoutSec} s. The message was delivered or is queued; read_session shows the reply later.`;
  if (a.error) return `The turn ended without an answer: ${a.error}${a.answer ? `\n\n${a.answer}` : ''}`;
  return a.answer ?? 'The turn ended without a text answer.';
}

/** Runs one tool call against the daemon; what the daemon refuses comes back as the tool's error. */
async function callTool(rpc: Rpc, name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  switch (name) {
    case 'list_sessions': {
      const r = (await rpc('sessionTools.list', {})) as { sessions: ToolSession[] };
      return { text: listText(r.sessions) };
    }
    case 'read_session': {
      const limit = int(args.limit);
      const r = (await rpc('sessionTools.read', { id: str(args.id) ?? '', ...(limit ? { limit } : {}) })) as { text: string };
      return { text: r.text };
    }
    case 'send_to_session': {
      const r = (await rpc('sessionTools.send', { id: str(args.id) ?? '', message: str(args.message) ?? '' })) as { queued: boolean };
      return { text: r.queued ? 'Queued: the session is at work and gets the message when its turn ends.' : 'Sent.' };
    }
    case 'ask_session': {
      const timeoutSec = Math.min(int(args.timeoutSec) ?? SESSION_TOOL_LIMITS.askDefaultSec, SESSION_TOOL_LIMITS.askMaxSec);
      const r = (await rpc('sessionTools.ask', {
        id: str(args.id) ?? '',
        message: str(args.message) ?? '',
        timeoutSec,
      })) as ToolAnswer;
      return { text: answerText(r, timeoutSec), ...(r.error ? { isError: true } : {}) };
    }
    default:
      return { text: `unknown tool ${name}`, isError: true };
  }
}

/** The MCP server on stdin and stdout: newline-delimited JSON-RPC, tools only. */
export function serveSessionTools(env: NodeJS.ProcessEnv = process.env): void {
  const url = env[TOOLS_URL_ENV];
  const token = env[TOOLS_TOKEN_ENV];
  const rpc: Rpc = url && token ? daemonRpc(url, token) : async () => Promise.reject(new Error('started without its token'));
  const write = (m: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const answer = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: str(params.protocolVersion) ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: SESSION_TOOLS_SERVER, title: 'ezAI sessions', version: '1' },
        };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, ...t })) };
      case 'tools/call': {
        const name = str(params.name) ?? '';
        const args = params.arguments && typeof params.arguments === 'object' ? (params.arguments as Record<string, unknown>) : {};
        try {
          const r = await callTool(rpc, name, args);
          return { content: [{ type: 'text', text: r.text }], ...(r.isError ? { isError: true } : {}) };
        } catch (e) {
          return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true };
        }
      }
      default:
        throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
    }
  };
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    let m: { id?: unknown; method?: unknown; params?: unknown };
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof m.method !== 'string' || m.id === undefined) return; // notifications and answers
    const id = m.id;
    const params = m.params && typeof m.params === 'object' ? (m.params as Record<string, unknown>) : {};
    answer(m.method, params).then(
      (result) => write({ id, result }),
      (e: Error & { code?: number }) => write({ id, error: { code: e.code ?? -32603, message: e.message } }),
    );
  });
  lines.on('close', () => process.exit(0));
}
