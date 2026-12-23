// Codex sends the tools of MCP servers (and some of its own) to the Responses API as one tool of type "namespace" each, which
// only OpenAI's API knows: llama.cpp, vLLM and similar servers drop such a tool without a word, so the model never sees the
// side browser, ezAI's session tools or the user's MCP servers. For an API account other than OpenAI, the session host puts this
// relay between Codex and the server. On the way out every namespace becomes plain functions named <namespace>__<tool>, and
// earlier calls in the history are renamed to match; on the way back a call of such a name gets its tool name and namespace
// again, so Codex runs it as before. Everything else passes as it is, streams included.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { isRecord } from '../lib/guards.ts';

export interface CodexRelay {
  /** The base URL Codex is given in place of the server's: loopback, with a random path only this process knows. */
  url: string;
  close(): void;
}

/** What a plain function name stands for. */
type Names = Map<string, { namespace: string; name: string }>;

/** Headers that belong to one connection, or that the relay sets again. */
const HOP = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'upgrade', 'proxy-connection', 'te']);

/** Turns the namespace tools of a request body into plain functions; answers the new body and what each new name stands for. */
export function flattenRequest(body: string): { body: string; names: Names } {
  const names: Names = new Map();
  let j: unknown;
  try {
    j = JSON.parse(body);
  } catch {
    return { body, names };
  }
  if (!isRecord(j) || !Array.isArray(j.tools)) return { body, names };
  let changed = false;
  j.tools = j.tools.flatMap((t: unknown) => {
    if (!isRecord(t) || t.type !== 'namespace' || typeof t.name !== 'string' || !Array.isArray(t.tools)) return [t];
    changed = true;
    const ns = t.name;
    return t.tools.filter(isRecord).map((f) => {
      const flat = `${ns}__${String(f.name)}`;
      names.set(flat, { namespace: ns, name: String(f.name) });
      return { ...f, name: flat };
    });
  });
  // calls made earlier in the conversation carry their namespace: the server sees them under the name it was offered
  if (Array.isArray(j.input))
    j.input = j.input.map((it: unknown) => {
      if (!isRecord(it) || it.type !== 'function_call' || typeof it.namespace !== 'string') return it;
      changed = true;
      const { namespace, ...rest } = it;
      return { ...rest, name: `${namespace}__${String(it.name)}` };
    });
  return { body: changed ? JSON.stringify(j) : body, names };
}

/** Gives every function call of a plain name its tool name and namespace again, anywhere in `v`. */
export function unflatten(v: unknown, names: Names): unknown {
  if (Array.isArray(v)) return v.map((x) => unflatten(x, names));
  if (!isRecord(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = unflatten(x, names);
  const orig = out.type === 'function_call' && typeof out.name === 'string' ? names.get(out.name) : undefined;
  if (orig) Object.assign(out, orig);
  return out;
}

/** Rewrites the `data:` lines of a server-sent event stream; a line may arrive in pieces. */
export function sseRewriter(names: Names): { push(chunk: string): string; end(): string } {
  let rest = '';
  const line = (l: string): string => {
    if (!l.startsWith('data:')) return l;
    try {
      return `data: ${JSON.stringify(unflatten(JSON.parse(l.slice(5).trim()), names))}`;
    } catch {
      return l;
    }
  };
  return {
    push(chunk) {
      rest += chunk;
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      return lines.map((l) => `${line(l)}\n`).join('');
    },
    end: () => (rest ? line(rest) : ''),
  };
}

const readBody = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

/**
 * Starts the relay for one Codex process. `upstream` is the base URL of the account's server (as in Codex's config); a request
 * to `<url>/<path>` goes to `<upstream>/<path>`, with Codex's own headers (its key among them). Only loopback, only under the
 * random path, never from a web page (any `Origin` is refused), and redirects are not followed, so the key goes nowhere else.
 */
export async function serveCodexRelay(upstream: string): Promise<CodexRelay> {
  const base = upstream.replace(/\/+$/, '');
  const prefix = `/${randomBytes(18).toString('base64url')}`;
  const live = new Set<AbortController>();
  const server = createServer((req, res) => {
    void relay(req, res).catch(() => {
      // a stream that broke off halfway ends there; Codex retries it as it would a dropped connection
      if (res.headersSent) res.end();
      else
        res
          .writeHead(502, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'ezAI relay: the model server could not be reached' } }));
    });
  });
  async function relay(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? '';
    if (req.headers.origin !== undefined) {
      res.writeHead(403).end();
      return;
    }
    if (path !== prefix && !path.startsWith(`${prefix}/`) && !path.startsWith(`${prefix}?`)) {
      res.writeHead(404).end();
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (v !== undefined && !HOP.has(k)) for (const x of Array.isArray(v) ? v : [v]) headers.append(k, x);
    const raw = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
    let body: Uint8Array<ArrayBuffer> | string | undefined = raw ? Uint8Array.from(raw) : undefined;
    let names: Names = new Map();
    if (raw && String(req.headers['content-type'] ?? '').includes('json')) {
      const flat = flattenRequest(raw.toString('utf8'));
      body = flat.body;
      names = flat.names;
    }
    const ctl = new AbortController();
    live.add(ctl);
    res.on('close', () => ctl.abort());
    try {
      const up = await fetch(base + path.slice(prefix.length), {
        method: req.method,
        headers,
        body,
        redirect: 'manual',
        signal: ctl.signal,
      });
      const type = up.headers.get('content-type') ?? '';
      const out: Record<string, string> = {};
      up.headers.forEach((v, k) => {
        if (!HOP.has(k) && k !== 'content-encoding') out[k] = v;
      });
      if (!up.body) {
        res.writeHead(up.status, out).end();
        return;
      }
      if (!names.size) {
        res.writeHead(up.status, out);
        await new Promise<void>((resolve, reject) =>
          Readable.fromWeb(up.body as import('node:stream/web').ReadableStream)
            .on('error', reject)
            .pipe(res)
            .on('finish', resolve),
        );
        return;
      }
      if (type.includes('text/event-stream')) {
        res.writeHead(up.status, out);
        const rw = sseRewriter(names);
        const dec = new TextDecoder();
        for await (const chunk of up.body) res.write(rw.push(dec.decode(chunk, { stream: true })));
        res.end(rw.end() + dec.decode());
        return;
      }
      const text = await up.text();
      let reply = text;
      try {
        reply = JSON.stringify(unflatten(JSON.parse(text), names));
      } catch {}
      res.writeHead(up.status, out).end(reply);
    } finally {
      live.delete(ctl);
    }
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}${prefix}`,
    close() {
      for (const c of live) c.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
