// The side browser for engines that run as their own program (Codex): a small MCP server over streamable HTTP on the loopback
// address, which only answers a request with its token and hands every tool call to `call`, as the in-process server does.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import { MCP_PROTOCOL_VERSION } from '../lib/mcp-client.ts';
import { PACKAGE_VERSION } from '../lib/package.ts';
import { browserToolSpecs, type ToolContent, type ToolResult } from './browser-tools.ts';

export interface BrowserHttp {
  /** Where the engine reaches the server, e.g. http://127.0.0.1:53124/mcp. */
  url: string;
  /** The value of the Authorization header every request must carry. */
  authorization: string;
  close(): void;
}

export interface BrowserHttpOptions {
  /** The model takes pictures: screenshot is offered and pictures in results are passed on. Without, they are left out. */
  images: boolean;
}

const MAX_BODY = 1024 * 1024;
const VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const NO_IMAGE = 'A picture was left out: the model of this session does not take images. Use snapshot for the text of the page.';

type Rpc = { jsonrpc: '2.0'; id: string | number | null } & ({ result: unknown } | { error: { code: number; message: string } });

/** The tools as MCP lists them: the shapes of sessions/browser-tools.ts as JSON Schema. */
async function toolList(images: boolean): Promise<Array<{ name: string; description: string; inputSchema: unknown }>> {
  const { z } = await import('zod');
  return Object.entries(browserToolSpecs(z))
    .filter(([name]) => images || name !== 'screenshot')
    .map(([name, spec]) => {
      const { $schema: _, ...inputSchema } = z.toJSONSchema(z.object(spec.shape));
      return { name, description: spec.description, inputSchema };
    });
}

function withoutImages(r: ToolResult): ToolResult {
  if (!r.content.some((c) => c.type === 'image')) return r;
  const content: ToolContent[] = r.content.map((c) => (c.type === 'image' ? { type: 'text', text: NO_IMAGE } : c));
  return { ...r, content };
}

function sameSecret(given: string | undefined, want: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

/** Starts the server; `call` runs one tool of sessions/browser-tools.ts and may reject, which the engine gets as an error result. */
export async function serveBrowserMcp(
  call: (name: string, args: unknown) => Promise<ToolResult>,
  opts: BrowserHttpOptions,
): Promise<BrowserHttp> {
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`;
  const tools = await toolList(opts.images);
  const names = new Set(tools.map((t) => t.name));

  async function answer(method: string, params: unknown): Promise<{ result: unknown } | { error: { code: number; message: string } }> {
    switch (method) {
      case 'initialize': {
        const asked = isRecord(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        return {
          result: {
            protocolVersion: VERSIONS.has(asked) ? asked : MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'browser', version: PACKAGE_VERSION },
          },
        };
      }
      case 'ping':
        return { result: {} };
      case 'tools/list':
        return { result: { tools } };
      case 'tools/call': {
        const name = isRecord(params) && typeof params.name === 'string' ? params.name : '';
        if (!names.has(name)) return { error: { code: -32602, message: `unknown tool: ${name}` } };
        const args = isRecord(params) && params.arguments !== undefined ? params.arguments : {};
        try {
          const r = await call(name, args);
          return { result: opts.images ? r : withoutImages(r) };
        } catch (e) {
          return { result: { content: [{ type: 'text', text: errText(e) }], isError: true } };
        }
      }
      default:
        return { error: { code: -32601, message: `method not found: ${method}` } };
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // a web page could reach a loopback port; the engine sends no Origin, a browser always does
    if (req.headers.origin !== undefined || !sameSecret(req.headers.authorization, authorization)) {
      res.writeHead(401).end();
      return;
    }
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    // no stream of server messages and no sessions to end: the engine then only posts
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    const body = await readBody(req);
    let msg: unknown;
    try {
      msg = body === null ? undefined : JSON.parse(body);
    } catch {
      msg = undefined;
    }
    if (!isRecord(msg) || typeof msg.method !== 'string') {
      const out: Rpc = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'expected one JSON-RPC request' } };
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      return;
    }
    // a notification or a response (to a request this server never makes) needs no answer
    if (msg.id === undefined || msg.id === null) {
      res.writeHead(202).end();
      return;
    }
    const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null;
    const out: Rpc = { jsonrpc: '2.0', id, ...(await answer(msg.method, msg.params)) };
    if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    authorization,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
