import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo, isIPv4, isIPv6 } from 'node:net';
import { extname, join, normalize, relative, sep } from 'node:path';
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
import { createWebFiles } from './web-files.ts';

const WEB_ROOT = join(PACKAGE_ROOT, 'web');

/** The libraries the web app imports, served from the installed packages under the names its import map uses. */
const VENDOR: Record<string, string> = {
  'marked.esm.js': 'node_modules/marked/lib/marked.esm.js',
  'purify.es.mjs': 'node_modules/dompurify/dist/purify.es.mjs',
  'highlight.esm.js': 'node_modules/@highlightjs/cdn-assets/es/highlight.min.js',
};

/** CSP hashes of the inline scripts in the page (its import map and what starts it), so script-src needs no 'unsafe-inline'. */
function inlineScriptHashes(html: string): string {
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
  /** Looks at the main token again: when it was rotated or edited, the connections of the old one close now (startDaemon watches the file). */
  tokenChanged(): void;
  close(): Promise<void>;
}

/** How long a new socket may take to send its auth frame. */
export const AUTH_TIMEOUT_MS = 5000;
/** Wrong tokens from one address within `AUTH_WINDOW_MS` before further attempts are refused unseen. */
const AUTH_MAX_FAILURES = 5;
const AUTH_WINDOW_MS = 60_000;
/** Addresses with recent failures kept at most; past it the oldest go, so a crowd of addresses cannot grow the map without end. */
export const AUTH_MAX_ADDRESSES = 10_000;
/** Sockets from remote clients that have not signed in yet, per address and in all; a direct local client is never held back by them. */
export const PENDING_MAX_PER_ADDRESS = 10;
export const PENDING_MAX_REMOTE = 200;
/** How long a socket refused before sign-in may take to answer the close frame before it is cut off (ws would wait 30 s). */
export const CLOSE_GRACE_MS = 1000;
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** Headers only a proxy adds: tailscaled sets X-Forwarded-For, and Tailscale-* headers such as Tailscale-Funnel-Request. */
const PROXY_HEADERS = new Set(['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip']);

/**
 * Whether a request is remote: it came through a proxy (Tailscale Serve or Funnel) or from another machine, not straight
 * from this one. tailscaled connects from loopback too, so the peer address alone says nothing. A request is direct
 * (local) only when all of these hold: the peer is a loopback address; it has none of the proxy headers above and no
 * header starting with `Tailscale-`; and its Host is a loopback name with the port the daemon listens on (`hosts`).
 * tailscaled passes the client's Host on (the tailnet name) and adds X-Forwarded-For, plus Tailscale-Funnel-Request for
 * Funnel, so each of these marks its requests, and a client cannot take away what the proxy adds. A local process can
 * make itself look remote, which only takes rights away from it.
 */
export function isRemote(req: Pick<IncomingMessage, 'headers' | 'socket'>, hosts: readonly string[]): boolean {
  if (!LOOPBACK_PEERS.has(req.socket.remoteAddress ?? '')) return true;
  if (Object.keys(req.headers).some((h) => PROXY_HEADERS.has(h) || h.startsWith('tailscale-'))) return true;
  return !hosts.includes((req.headers.host ?? '').toLowerCase());
}

/** An IPv6 address stands for its /64: one customer gets a whole /64, so each of its addresses must not count as another client. */
export function addressKey(address: string): string {
  const ip = address.split('%')[0] ?? '';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped && isIPv4(mapped)) return mapped;
  if (!isIPv6(ip)) return address;
  const groups = (part: string) => (part ? part.split(':').flatMap((g) => (g.includes('.') ? ['0', '0'] : [g])) : []);
  const [head = '', tail] = ip.split('::');
  const front = groups(head);
  const back = tail === undefined ? [] : groups(tail);
  const all = [...front, ...Array<string>(8 - front.length - back.length).fill('0'), ...back];
  return `${all
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(':')}::/64`;
}

/**
 * Who a wrong token is counted against. Tailscale Serve and Funnel reach the daemon from loopback, with the client's
 * address in X-Forwarded-For (tailscaled sets it, replacing what the client sent): the last entry is the one the proxy
 * saw. Anyone else on loopback could write the header too, but a local process can read the token file anyway. A remote
 * request without the header gets a bucket of its own, never the one of this machine's own clients. IPv6 addresses go by
 * their /64 (`addressKey`).
 */
export function authAddress(req: Pick<IncomingMessage, 'headers' | 'socket'>, remote = false): string {
  const peer = req.socket.remoteAddress ?? '?';
  if (!LOOPBACK_PEERS.has(peer)) return addressKey(peer);
  const forwarded = req.headers['x-forwarded-for'];
  const last = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? '')).split(',').pop()?.trim();
  if (last) return `fwd:${addressKey(last)}`;
  return remote ? 'fwd:unknown' : peer;
}
/** Whether a Host header names an allowed origin; a proxy may send the scheme's default port along (`name:443`). */
export function originHost(origin: string, host: string): boolean {
  const u = URL.parse(origin);
  if (!u) return false;
  return host === u.host || (!u.port && host === `${u.hostname}:${u.protocol === 'https:' ? 443 : 80}`);
}
/**
 * Wrong tokens per address within `AUTH_WINDOW_MS`. An address that fails again moves to the end, so a full table drops
 * the one that failed longest ago: constant work per failure, however many addresses there are.
 */
export function failureTable(maxAddresses = AUTH_MAX_ADDRESSES, now: () => number = Date.now) {
  const table = new Map<string, number[]>();
  return {
    limited(ip: string): boolean {
      const all = table.get(ip);
      if (!all) return false;
      const list = all.filter((t) => now() - t < AUTH_WINDOW_MS);
      if (!list.length)
        table.delete(ip); // no stale entries per address
      else if (list.length !== all.length) table.set(ip, list);
      return list.length >= AUTH_MAX_FAILURES;
    },
    fail(ip: string): void {
      const list = table.get(ip) ?? [];
      table.delete(ip);
      table.set(ip, [...list, now()].slice(-AUTH_MAX_FAILURES));
      if (table.size > maxAddresses) {
        const oldest = table.keys().next().value;
        if (oldest !== undefined) table.delete(oldest);
      }
    },
    addresses: (): string[] => [...table.keys()],
  };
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
/** Until a socket has signed in: an auth frame is a few hundred bytes. */
export const PRE_AUTH_MAX_FRAME = 4096;
/** Build files in web/ the app does not load; any case, since the file system may ignore it (macOS). */
const BUILD_ONLY = (path: string) => {
  const rel = path.toLowerCase();
  return rel === 'tsconfig.json' || rel.startsWith(`types${sep}`) || rel.endsWith('.d.ts');
};

/** ws fixes maxPayload for a whole server; a socket that signed in gets the large limit on its own receiver (ws 8). */
function allowLargeFrames(ws: WebSocket): void {
  const receiver: unknown = Reflect.get(ws, '_receiver');
  if (!isRecord(receiver) || typeof receiver._maxPayload !== 'number') throw new Error('ws receiver has no _maxPayload');
  receiver._maxPayload = MAX_FRAME;
}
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
  const vendorFiles = Object.fromEntries(Object.entries(VENDOR).map(([name, file]) => [name, join(PACKAGE_ROOT, file)]));
  const web = createWebFiles(webRoot, vendorFiles, (path) => !BUILD_ONLY(path) && !path.split(sep).some((part) => part.startsWith('.')));
  let scriptSrcFor = { html: '', value: "'self'" };
  const scriptSrc = (html: string): string => {
    if (html !== scriptSrcFor.html) scriptSrcFor = { html, value: `'self' ${inlineScriptHashes(html)}`.trim() };
    return scriptSrcFor.value;
  };
  const failures = failureTable();
  const rateLimited = failures.limited;
  const failed = failures.fail;
  let knownMain = opts.mainToken();
  type Credential = 'main' | 'tool' | 'device' | 'other';
  /** Signed-in sockets by what they signed in with: a rotation closes the main, tool and device ones, removing a device its own. */
  const signedIn = new Map<WebSocket, { credential: Credential; device?: string }>();
  /** Sockets of remote clients that have not signed in yet, per address. */
  const pending = new Map<string, number>();
  let pendingTotal = 0;

  /** The current main token; when it was rotated, whoever signed in with the old one (or a tool or device token of its time) is disconnected first. */
  const currentMain = (): string => {
    const now = opts.mainToken();
    if (now !== knownMain) {
      knownMain = now;
      for (const [ws, s] of signedIn) {
        if (s.credential === 'other') continue;
        signedIn.delete(ws);
        ws.close(CLOSE_AUTH_TIMEOUT_OR_FAILED, 'token rotated');
      }
      app.services.devices?.prune();
    }
    return now;
  };
  const closeDevices = (ids: string[] | 'all') => {
    for (const [ws, s] of signedIn) {
      if (s.credential !== 'device' || (ids !== 'all' && !ids.includes(s.device ?? ''))) continue;
      signedIn.delete(ws);
      ws.close(CLOSE_AUTH_TIMEOUT_OR_FAILED, 'device removed');
    }
  };
  app.bus.on('devices.revoked', closeDevices);

  type Auth = { scopes: Scope[]; credential: Credential; session?: string; device?: string; token?: string };
  /**
   * The main token is never rate limited: every connection comes from the same loopback address, so a limit would let any
   * local process lock the user out. A tool token counts only from a direct local connection (`isRemote`).
   */
  const resolveToken = async (frame: Record<string, unknown>, ip: string, remote: boolean, userAgent: string): Promise<Auth | null> => {
    const { token: t, pair } = frame;
    if (typeof pair === 'string' && pair) {
      currentMain();
      if (rateLimited(ip)) return null;
      const paired = app.services.devices?.redeem(pair, userAgent);
      if (paired) return { scopes: ['admin'], credential: 'device', device: paired.id, token: paired.token };
      failed(ip);
      return null;
    }
    if (typeof t !== 'string' || !t) return null;
    if (tokenEquals(t, currentMain())) return { scopes: ['admin'], credential: 'main' };
    if (rateLimited(ip)) return null;
    const session = remote ? null : toolTokenSession(app.toolKey(), t);
    if (session) return { scopes: ['session-tools'], credential: 'tool', session };
    const device = app.services.devices?.signIn(t);
    if (device) return { scopes: ['admin'], credential: 'device', device };
    const scopes = (await opts.extraTokens?.(t)) ?? null;
    if (scopes) return { scopes, credential: 'other' };
    failed(ip);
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
      ...new Set([
        "'self'",
        `ws://127.0.0.1:${listeningPort()}`,
        `ws://localhost:${listeningPort()}`,
        ...app.config.allowedOrigins.map((origin) => origin.replace(/^http/, 'ws')),
      ]),
    ].join(' ');
  /** The names this server answers to on loopback, as they appear in a Host header and in an origin. */
  const loopbackHosts = () => [`127.0.0.1:${listeningPort()}`, `localhost:${listeningPort()}`, `[::1]:${listeningPort()}`];
  /** The web app this server serves is always allowed to connect, whatever port it ended up on; `allowedOrigins` adds to that. */
  const originAllowed = (origin: string) =>
    origin !== 'null' && (loopbackHosts().some((host) => origin === `http://${host}`) || app.config.allowedOrigins.includes(origin));
  /** Guards against DNS rebinding: a page whose name was re-pointed at 127.0.0.1 still sends its own name in the Host header. */
  /** Host names refused once, logged once each: the reason a phone or proxy gets "forbidden host". */
  const refusedHosts = new Set<string>();
  const hostAllowed = (header: string | undefined): boolean => {
    if (!header) return false;
    // a fully qualified name may end in a dot (`name.ts.net.`); it is the same name
    const host = header.toLowerCase().replace(/\.(:\d+)?$/, '$1');
    const bound = `${opts.host.includes(':') ? `[${opts.host}]` : opts.host}:${listeningPort()}`;
    const ok =
      loopbackHosts().includes(host) ||
      host === bound.toLowerCase() ||
      app.config.allowedOrigins.some((origin) => originHost(origin, host));
    if (!ok && refusedHosts.size < 50 && !refusedHosts.has(host)) {
      refusedHosts.add(host);
      app.log.warn('refused a request for a host that is not allowed', { host: host.slice(0, 200) });
    }
    return ok;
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
      const remote = isRemote(req, loopbackHosts());
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        // the version and commit only for this machine (the CLI asks them): a stranger learns nothing about the build
        res.end(JSON.stringify(remote ? { ok: true } : { ok: true, version: app.version, rev: app.rev, protocol: PROTOCOL_VERSION }));
        return;
      }
      const [, previewId, previewPath] = /^\/preview\/([0-9a-f]{24})\/(.*)$/.exec(path) ?? [];
      if (previewId && previewPath !== undefined && app.services.preview) {
        // a preview URL is a capability without sign-in: one that leaked must not work from outside this machine
        const hit = remote ? null : await app.services.preview.read(previewId, previewPath);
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
          'x-frame-options': 'DENY',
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
      const asked = await web.resolve(path);
      const name = asked.path.startsWith('/vendor/') ? asked.path.slice('/vendor/'.length) : '';
      const vendored = Object.hasOwn(VENDOR, name) ? VENDOR[name] : undefined;
      let rel = asked.path;
      if (rel.endsWith('/')) rel += 'index.html';
      const file = vendored ? join(PACKAGE_ROOT, vendored) : normalize(join(webRoot, rel));
      if (!vendored && file !== webRoot && !file.startsWith(webRoot + sep)) {
        res.writeHead(403);
        res.end();
        return;
      }
      const inWeb = vendored ? '' : relative(webRoot, file);
      const hidden = inWeb.split(sep).some((part) => part.startsWith('.'));
      const st = hidden || BUILD_ONLY(inWeb) ? null : await stat(file).catch(() => null);
      if (!st?.isFile()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const isPage = file === join(webRoot, 'index.html');
      const page = await web.page(remote, !isPage);
      const stamp = isPage ? page.version : `${st.size.toString(36)}-${Math.trunc(st.mtimeMs).toString(36)}`;
      // on this computer compressing costs more than it saves
      const accepts = remote ? String(req.headers['accept-encoding'] ?? '') : '';
      const headers: Record<string, string> = {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        // an address with the version in it never gets another answer
        'cache-control': asked.current && !isPage ? 'private, max-age=31536000, immutable' : 'no-cache',
        etag: `W/"${stamp}"`,
        vary: 'accept-encoding',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'content-security-policy': `default-src 'self'; script-src ${scriptSrc(page.html)}; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src ${connectSrc()}; frame-ancestors 'none'; base-uri 'none'`,
      };
      if (req.headers['if-none-match'] === headers.etag) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      const { body, encoding } = await (isPage ? web.text(page.html, accepts) : web.body(file, stamp, accepts));
      if (encoding) headers['content-encoding'] = encoding;
      headers['content-length'] = String(body.length);
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (e) {
      app.log.error('http error', { e: String(e) });
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(500);
        res.end();
      }
    }
  };
  /** A slow client cannot hold a connection open for long without sending a whole request. */
  const limitSlow = (s: Server) => {
    s.headersTimeout = 10_000;
    s.requestTimeout = 30_000;
    return s;
  };
  const server = limitSlow(createServer(handle));

  // the large limit comes once a socket signed in (`allowLargeFrames`)
  const wss = new WebSocketServer({ noServer: true, maxPayload: PRE_AUTH_MAX_FRAME });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // a path such as `//x:99999` is no URL: it must be refused, not throw before any check
    const url = URL.parse(req.url ?? '/', 'http://x');
    const origin = req.headers.origin;
    if (url?.pathname !== '/ws' || !hostAllowed(req.headers.host) || (origin !== undefined && !originAllowed(origin))) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const remote = isRemote(req, loopbackHosts());
    const ip = authAddress(req, remote);
    if (remote && ((pending.get(ip) ?? 0) >= PENDING_MAX_PER_ADDRESS || pendingTotal >= PENDING_MAX_REMOTE)) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req, remote, ip));
  };
  server.on('upgrade', onUpgrade);

  function onConnection(ws: WebSocket, req: IncomingMessage, remote: boolean, ip: string) {
    let client: Client | null = null;
    /** Counted among the remote sockets that have not signed in, until it does or goes. */
    let waiting = remote;
    if (waiting) {
      pending.set(ip, (pending.get(ip) ?? 0) + 1);
      pendingTotal++;
    }
    const stopWaiting = () => {
      if (!waiting) return;
      waiting = false;
      pendingTotal--;
      const n = (pending.get(ip) ?? 1) - 1;
      if (n > 0) pending.set(ip, n);
      else pending.delete(ip);
    };
    const send = (frame: object) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    /** The close code tells an honest client why; its slot is free at once, and a peer that ignores the close frame is cut off after CLOSE_GRACE_MS. */
    const cutOff = () => {
      stopWaiting();
      setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref();
    };
    const refuse = (code: number, reason: string) => {
      ws.close(code, reason);
      cutOff();
    };
    const authTimer = setTimeout(() => {
      if (!client) refuse(CLOSE_AUTH_TIMEOUT_OR_FAILED, 'auth timeout');
    }, opts.authTimeoutMs ?? AUTH_TIMEOUT_MS);

    /** Set while the token of the auth frame is being checked: frames sent right behind it wait for the outcome. */
    let authenticating: Promise<unknown> | null = null;

    const onFrame = async (raw: unknown): Promise<void> => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        refuse(CLOSE_PROTOCOL_ERROR, 'invalid json');
        return;
      }
      if (!isRecord(msg) || Array.isArray(msg)) {
        refuse(CLOSE_PROTOCOL_ERROR, 'invalid frame');
        return;
      }

      if (authenticating) await authenticating;
      // refused meanwhile: nothing behind the auth frame is answered
      if (ws.readyState !== ws.OPEN) return;

      if (!client) {
        if (msg.op !== 'auth') {
          refuse(CLOSE_AUTH_TIMEOUT_OR_FAILED, 'unauthorized');
          return;
        }
        // a resolver that throws is a failed sign-in, not an unhandled rejection
        const checking = resolveToken(msg, ip, remote, String(req.headers['user-agent'] ?? '')).catch((e: unknown) => {
          app.log.error('token check failed', { e: errText(e) });
          return null;
        });
        authenticating = checking;
        const auth = await checking;
        authenticating = null;
        if (!auth || ws.readyState !== ws.OPEN) {
          refuse(CLOSE_AUTH_TIMEOUT_OR_FAILED, 'unauthorized');
          return;
        }
        clearTimeout(authTimer);
        stopWaiting();
        allowLargeFrames(ws);
        client = {
          id: `c_${hashToken(String(auth.device ?? msg.token)).slice(0, 8)}_${app.newId().slice(0, 8)}`,
          scopes: new Set(auth.scopes),
          ...(auth.session ? { session: auth.session } : {}),
          ...(auth.device ? { device: auth.device } : {}),
          ...(remote ? { remote } : {}),
          ...(auth.credential === 'main' ? { main: true } : {}),
          send,
        };
        signedIn.set(ws, { credential: auth.credential, ...(auth.device ? { device: auth.device } : {}) });
        app.clients.add(client);
        send(eventFrame('auth.ok', { scopes: auth.scopes, clientId: client.id, ...(auth.token ? { token: auth.token } : {}) }));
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
      stopWaiting();
      signedIn.delete(ws);
      if (client) {
        app.clients.delete(client);
        app.bus.emit('client.closed', client);
      }
    });
    // ws closes on a bad frame (too large: 1009) by itself
    ws.on('error', () => {
      if (!client) cutOff();
    });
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
          tokenChanged: () => void currentMain(),
          close: () =>
            new Promise((r) => {
              app.bus.off('devices.revoked', closeDevices);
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
      const twin = limitSlow(createServer(handle));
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
