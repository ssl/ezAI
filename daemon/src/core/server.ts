import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { type WebSocket, WebSocketServer } from 'ws';
import {
  CLOSE_AUTH_TIMEOUT_OR_FAILED,
  CLOSE_PROTOCOL_ERROR,
  type OpResults,
  PROTOCOL_VERSION,
  type RequestFrame,
  type Scope,
} from '../../../protocol/index.ts';
import { validate } from '../../../protocol/schema.ts';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import { PACKAGE_ROOT } from '../lib/package.ts';
import { type App, type Client, eventFrame, ProtoErr } from './app.ts';
import { hashToken, tokenEquals, toolTokenSession } from './token.ts';

const WEB_ROOT = join(PACKAGE_ROOT, 'web');

/** The libraries the web app imports, served from the installed packages under the names its import map uses. */
const VENDOR: Record<string, string> = {
  'marked.esm.js': 'node_modules/marked/lib/marked.esm.js',
  'purify.es.mjs': 'node_modules/dompurify/dist/purify.es.mjs',
  'highlight.esm.js': 'node_modules/@highlightjs/cdn-assets/es/highlight.min.js',
};

/** CSP hashes of the inline scripts in index.html (its import map), so script-src needs no 'unsafe-inline'. */
function inlineScriptHashes(webRoot: string): string {
  const html = readFileSync(join(webRoot, 'index.html'), 'utf8');
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(
      ([, body]) =>
        `'sha256-${createHash('sha256')
          .update(body ?? '')
          .digest('base64')}'`,
    )
    .join(' ');
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

/** Returns scopes for a valid token, or null. */
export type TokenResolver = (token: string) => Promise<Scope[] | null> | Scope[] | null;

export interface StartedServer {
  server: Server;
  port: number;
  close(): Promise<void>;
}

/** How long a new socket may take to send its auth frame. */
export const AUTH_TIMEOUT_MS = 5000;
/** Wrong tokens from one address within `AUTH_WINDOW_MS` before further attempts are refused unseen. */
const AUTH_MAX_FAILURES = 5;
const AUTH_WINDOW_MS = 60_000;
/** Addresses with recent failures kept at most; past it the stale ones go, so a crowd of addresses cannot grow the map without end. */
const AUTH_MAX_ADDRESSES = 10_000;
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Who a wrong token is counted against. Tailscale Serve and Funnel reach the daemon from loopback, with the client's
 * address in X-Forwarded-For (tailscaled sets it, replacing what the client sent): the last entry is the one the proxy
 * saw. Anyone else on loopback could write the header too, but a local process can read the token file anyway.
 */
export function authAddress(req: Pick<IncomingMessage, 'headers' | 'socket'>): string {
  const peer = req.socket.remoteAddress ?? '?';
  const forwarded = req.headers['x-forwarded-for'];
  const last = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? '')).split(',').pop()?.trim();
  return LOOPBACK_PEERS.has(peer) && last ? `fwd:${last}` : peer;
}
/** Whether a Host header names an allowed origin; a proxy may send the scheme's default port along (`name:443`). */
export function originHost(origin: string, host: string): boolean {
  const u = URL.parse(origin);
  if (!u) return false;
  return host === u.host || (!u.port && host === `${u.hostname}:${u.protocol === 'https:' ? 443 : 80}`);
}
/** A preview is streamed, so this is not about memory: it keeps a link to a huge file from tying up the daemon. */
export const PREVIEW_MAX_BYTES = 64 * 1024 * 1024;
/** Percent-decoded path, or null when the encoding is broken (answered with 400 instead of a 500). */
function safeDecode(p: string): string | null {
  try {
    return decodeURIComponent(p);
  } catch {
    return null;
  }
}
const MAX_FRAME = 8 * 1024 * 1024;
/** A loopback bind listens on the other loopback address as well, on the same port (no IPv6 is fine). */
const LOOPBACK_TWIN: Record<string, string> = { '127.0.0.1': '::1', '::1': '127.0.0.1' };
/** `localhost` would bind whichever address the resolver gives first, so it binds both, like `127.0.0.1`. */
const listenHost = (host: string): string => (host.toLowerCase() === 'localhost' ? '127.0.0.1' : host);

export function startServer(
  app: App,
  opts: {
    port: number;
    host: string;
    /** The main token as it is now: asked at every sign-in, so a rotated token takes effect in a running daemon. */
    mainToken: () => string;
    extraTokens?: TokenResolver;
    webRoot?: string;
    /** See AUTH_TIMEOUT_MS; tests shorten it. */
    authTimeoutMs?: number;
  },
): Promise<StartedServer> {
  const webRoot = opts.webRoot ?? WEB_ROOT;
  /** Read again when index.html changes, since an update of only the web app does not restart the daemon. */
  let scriptSrcFor = { mtime: -1, value: '' };
  const scriptSrc = (): string => {
    const mtime = statSync(join(webRoot, 'index.html')).mtimeMs;
    if (mtime !== scriptSrcFor.mtime) scriptSrcFor = { mtime, value: `'self' ${inlineScriptHashes(webRoot)}`.trim() };
    return scriptSrcFor.value;
  };
  const authFailures = new Map<string, number[]>();
  let knownMain = opts.mainToken();
  /** The connections signed in with the main token: closed when it is rotated. */
  const mainSockets = new Set<WebSocket>();

  /** The current main token; when it was rotated, whoever signed in with the old one is disconnected first. */
  const currentMain = (): string => {
    const now = opts.mainToken();
    if (now !== knownMain) {
      knownMain = now;
      for (const ws of mainSockets) ws.close(CLOSE_AUTH_TIMEOUT_OR_FAILED, 'token rotated');
      mainSockets.clear();
    }
    return now;
  };

  /** The main token is never rate limited: every connection comes from the same loopback address, so a limit would let any local process lock the user out. */
  const resolveToken = async (t: unknown, ip: string): Promise<{ scopes: Scope[]; main: boolean; session?: string } | null> => {
    if (typeof t !== 'string' || !t) return null;
    if (tokenEquals(t, currentMain())) return { scopes: ['admin'], main: true };
    if (rateLimited(ip)) return null;
    const session = toolTokenSession(app.toolKey, t);
    if (session) return { scopes: ['session-tools'], main: false, session };
    const scopes = (await opts.extraTokens?.(t)) ?? null;
    if (scopes) return { scopes, main: false };
    authFailures.set(ip, [...(authFailures.get(ip) ?? []), Date.now()]);
    if (authFailures.size > AUTH_MAX_ADDRESSES) {
      for (const key of [...authFailures.keys()]) rateLimited(key);
      // still too many recent ones: the oldest addresses go first
      for (const key of authFailures.keys()) {
        if (authFailures.size <= AUTH_MAX_ADDRESSES) break;
        authFailures.delete(key);
      }
    }
    return null;
  };

  /** The port actually listened on: differs from `opts.port` when that is 0, and from `config.port` with `--port`. */
  const listeningPort = () => {
    const addr = server.address();
    return addr && typeof addr === 'object' ? addr.port : opts.port;
  };
  /** The page may open the WebSocket on its own origin, also when it is reached through an allowed origin (a phone over a private network). */
  const connectSrc = () =>
    [
      "'self'",
      `ws://127.0.0.1:${listeningPort()}`,
      `ws://localhost:${listeningPort()}`,
      ...app.config.allowedOrigins.map((origin) => origin.replace(/^http/, 'ws')),
    ].join(' ');
  /** The names this server answers to on loopback, as they appear in a Host header and in an origin. */
  const loopbackHosts = () => [`127.0.0.1:${listeningPort()}`, `localhost:${listeningPort()}`, `[::1]:${listeningPort()}`];
  /** The web app this server serves is always allowed to connect, whatever port it ended up on; `allowedOrigins` adds to that. */
  const originAllowed = (origin: string) =>
    origin !== 'null' && (loopbackHosts().some((host) => origin === `http://${host}`) || app.config.allowedOrigins.includes(origin));
  /** Guards against DNS rebinding: a page whose name was re-pointed at 127.0.0.1 still sends its own name in the Host header. */
  const hostAllowed = (header: string | undefined): boolean => {
    if (!header) return false;
    const host = header.toLowerCase();
    const bound = `${opts.host.includes(':') ? `[${opts.host}]` : opts.host}:${listeningPort()}`;
    return (
      loopbackHosts().includes(host) || host === bound.toLowerCase() || app.config.allowedOrigins.some((origin) => originHost(origin, host))
    );
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!hostAllowed(req.headers.host)) {
        res.writeHead(403);
        res.end('forbidden host');
        return;
      }
      const url = new URL(req.url ?? '/', 'http://x');
      const path = safeDecode(url.pathname);
      if (path === null) {
        res.writeHead(400);
        res.end('bad request');
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: app.version, rev: app.rev, protocol: PROTOCOL_VERSION }));
        return;
      }
      const [, previewId, previewPath] = /^\/preview\/([0-9a-f]{24})\/(.*)$/.exec(path) ?? [];
      if (previewId && previewPath !== undefined && app.services.preview) {
        const hit = await app.services.preview.read(previewId, previewPath);
        if (!hit) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        if (hit.size > PREVIEW_MAX_BYTES) {
          res.writeHead(413);
          res.end('too large');
          return;
        }
        res.writeHead(200, {
          'content-type': /^text\/html/.test(hit.mime) ? 'text/html; charset=utf-8' : hit.mime,
          'content-length': hit.size,
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          // the page may run its own scripts, but in an opaque origin: it cannot reach the app's storage or the daemon
          'content-security-policy': "sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'none'",
        });
        if (req.method === 'HEAD' || hit.size === 0) {
          res.end();
          return;
        }
        // exactly the announced bytes, also when the file grows meanwhile; a reader that goes away ends the stream
        await pipeline(createReadStream(hit.real, { end: hit.size - 1 }), res).catch(() => res.destroy());
        return;
      }
      const name = path.startsWith('/vendor/') ? path.slice('/vendor/'.length) : '';
      const vendored = Object.hasOwn(VENDOR, name) ? VENDOR[name] : undefined;
      let rel = path;
      if (rel.endsWith('/')) rel += 'index.html';
      const file = vendored ? join(PACKAGE_ROOT, vendored) : normalize(join(webRoot, rel));
      if (!vendored && file !== webRoot && !file.startsWith(webRoot + sep)) {
        res.writeHead(403);
        res.end();
        return;
      }
      const st = await stat(file).catch(() => null);
      if (!st?.isFile()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const body = req.method === 'HEAD' ? undefined : await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy': `default-src 'self'; script-src ${scriptSrc()}; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src ${connectSrc()}; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.end(body);
    } catch (e) {
      app.log.error('http error', { e: String(e) });
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(500);
        res.end();
      }
    }
  };
  const server = createServer(handle);

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const origin = req.headers.origin;
    if (url.pathname !== '/ws' || !hostAllowed(req.headers.host) || (origin !== undefined && !originAllowed(origin))) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req));
  };
  server.on('upgrade', onUpgrade);

  function rateLimited(ip: string): boolean {
    const now = Date.now();
    const list = (authFailures.get(ip) ?? []).filter((t) => now - t < AUTH_WINDOW_MS);
    if (list.length) authFailures.set(ip, list);
    else authFailures.delete(ip); // no stale entries per address
    return list.length >= AUTH_MAX_FAILURES;
  }

  function onConnection(ws: WebSocket, req: IncomingMessage) {
    const ip = authAddress(req);
    let client: Client | null = null;
    const send = (frame: object) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    const authTimer = setTimeout(() => {
      if (!client) ws.close(CLOSE_AUTH_TIMEOUT_OR_FAILED, 'auth timeout');
    }, opts.authTimeoutMs ?? AUTH_TIMEOUT_MS);

    /** Set while the token of the auth frame is being checked: frames sent right behind it wait for the outcome. */
    let authenticating: Promise<unknown> | null = null;

    const onFrame = async (raw: unknown): Promise<void> => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        ws.close(CLOSE_PROTOCOL_ERROR, 'invalid json');
        return;
      }
      if (!isRecord(msg)) {
        ws.close(CLOSE_PROTOCOL_ERROR, 'invalid frame');
        return;
      }

      if (authenticating) await authenticating;
      // refused meanwhile: nothing behind the auth frame is answered
      if (ws.readyState !== ws.OPEN) return;

      if (!client) {
        if (msg.op !== 'auth') {
          ws.close(CLOSE_AUTH_TIMEOUT_OR_FAILED, 'unauthorized');
          return;
        }
        // a resolver that throws is a failed sign-in, not an unhandled rejection
        const checking = resolveToken(msg.token, ip).catch((e: unknown) => {
          app.log.error('token check failed', { e: errText(e) });
          return null;
        });
        authenticating = checking;
        const auth = await checking;
        authenticating = null;
        if (!auth || ws.readyState !== ws.OPEN) {
          ws.close(CLOSE_AUTH_TIMEOUT_OR_FAILED, 'unauthorized');
          return;
        }
        clearTimeout(authTimer);
        client = {
          id: `c_${hashToken(String(msg.token)).slice(0, 8)}_${app.newId().slice(0, 8)}`,
          scopes: new Set(auth.scopes),
          ...(auth.session ? { session: auth.session } : {}),
          send,
        };
        if (auth.main) mainSockets.add(ws);
        app.clients.add(client);
        send(eventFrame('auth.ok', { scopes: auth.scopes, clientId: client.id }));
        return;
      }

      if (!isRequest(msg)) {
        send(eventFrame('error', { message: 'frame needs numeric id and op' }));
        return;
      }
      await dispatch(client, msg);
    };
    ws.on('message', (raw) => {
      onFrame(raw).catch((e: unknown) => app.log.error('ws frame failed', { e: errText(e) }));
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      mainSockets.delete(ws);
      if (client) {
        app.clients.delete(client);
        app.bus.emit('client.closed', client);
      }
    });
    ws.on('error', () => {});
  }

  /** A request as it came off the wire: id and op are checked, everything else still has to be. */
  type IncomingRequest = Record<string, unknown> & Pick<RequestFrame, 'id' | 'op'>;
  const isRequest = (m: Record<string, unknown>): m is IncomingRequest => typeof m.id === 'number' && typeof m.op === 'string';

  async function dispatch(client: Client, frame: IncomingRequest) {
    // params are always nested, so ops can use an `id` param freely
    const { id, op, params: rawParams, ...rest } = frame;
    const reply = (ok: boolean, payload: unknown) =>
      client.send(ok ? { id, ok: true, result: payload ?? null } : { id, ok: false, error: payload });
    if (Object.keys(rest).length) {
      reply(false, {
        code: 'bad_request',
        message: `unexpected top-level fields: ${Object.keys(rest).join(', ')} (put params under "params")`,
      });
      return;
    }
    if (rawParams !== undefined && (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams))) {
      reply(false, { code: 'bad_request', message: 'params must be an object' });
      return;
    }
    const params = (rawParams ?? {}) as Record<string, unknown>;
    if (op === 'hello') {
      const hello: OpResults['hello'] = {
        protocol: PROTOCOL_VERSION,
        version: app.version,
        rev: app.rev,
        capabilities: [...app.ops.keys()].sort(),
      };
      reply(true, hello);
      return;
    }
    const def = app.ops.get(op);
    if (!def) {
      reply(false, { code: 'not_found', message: `unknown op ${op}` });
      return;
    }
    if (!client.scopes.has('admin') && !client.scopes.has(def.scope)) {
      reply(false, { code: 'forbidden', message: `missing scope ${def.scope}` });
      return;
    }
    const err = validate(def.params ?? { type: 'object', properties: {} }, params);
    if (err) {
      reply(false, { code: 'bad_request', message: err });
      return;
    }
    try {
      const result = await def.handler(params, { app, client });
      if (def.audit) {
        const summary = typeof def.audit === 'function' ? def.audit(params) : op;
        app.audit({ clientId: client.id, op, profileId: typeof params.profileId === 'string' ? params.profileId : null, summary });
      }
      reply(true, result);
    } catch (e) {
      if (e instanceof ProtoErr) reply(false, { code: e.code, message: e.message, details: e.details });
      else {
        app.log.error(`op ${op} failed`, { e: String((e as Error)?.stack ?? e) });
        reply(false, { code: 'internal', message: 'internal error' });
      }
    }
  }

  return new Promise((resolveP, reject) => {
    server.once('error', reject);
    server.listen(opts.port, listenHost(opts.host), () => {
      const port = (server.address() as AddressInfo).port;
      const finish = (twin: Server | null) =>
        resolveP({
          server,
          port,
          close: () =>
            new Promise((r) => {
              for (const c of wss.clients) c.terminate();
              wss.close();
              twin?.close();
              twin?.closeAllConnections();
              server.close(() => r());
              // a request that is half sent or half answered would keep the server, and the stop, waiting for it
              server.closeAllConnections();
            }),
        });
      const other = LOOPBACK_TWIN[listenHost(opts.host)];
      if (!other) return finish(null);
      // `localhost` may reach either loopback address: one left free could be taken by another user, who then gets the token
      const twin = createServer(handle);
      twin.on('upgrade', onUpgrade);
      twin.once('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT') return finish(null);
        server.close();
        server.closeAllConnections();
        reject(e.code === 'EADDRINUSE' ? new Error(`port ${port} is taken on ${other} by another process`, { cause: e }) : e);
      });
      twin.listen(port, other, () => finish(twin));
    });
  });
}
