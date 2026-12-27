import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { connect as connectTcp, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import WebSocket from 'ws';
import type { Scope } from '../../protocol/index.ts';
import { COMMANDS } from '../src/cli.ts';
import { type App, silentLogger } from '../src/core/app.ts';
import { defaultConfig, saveConfig } from '../src/core/config.ts';
import type { TokenResolver } from '../src/core/server.ts';
import { mainToken, rotateMainToken } from '../src/core/token.ts';
import { type RunningDaemon, startDaemon } from '../src/daemon.ts';
import { fakeGit } from './fakes/fake-git.ts';
import { closeCodeOf, connect, RequestError, type TestClient } from './helpers.ts';

const started: Array<{ d: RunningDaemon; home: string }> = [];
const listener = createRequire(import.meta.url)('../../desktop/listener.cjs') as { tokenRefusal(url: string): Promise<string | null> };
after(async () => {
  for (const { d, home } of started) {
    await d.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

/** Like `startTestDaemon`, with what that leaves out: other tokens and a home that exists already. */
async function boot(opts: { extraTokens?: TokenResolver; home?: string; allowedOrigins?: string[]; webRoot?: string; bind?: string } = {}) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'ezai-server-'));
  process.env.EZAI_HOME = home;
  process.env.EZAI_SECRETS = 'file';
  const config = defaultConfig(0);
  config.fileRoots = [home];
  config.claudeConfigDir = join(home, 'claude');
  if (opts.allowedOrigins) config.allowedOrigins = opts.allowedOrigins;
  if (opts.bind) config.bind = opts.bind;
  const d = await startDaemon({
    config,
    port: 0,
    logger: silentLogger,
    update: { run: fakeGit().run, root: home },
    extraTokens: opts.extraTokens,
    webRoot: opts.webRoot,
  });
  started.push({ d, home });
  return { d, home, port: d.http.port, wsUrl: `ws://127.0.0.1:${d.http.port}/ws`, token: d.token };
}

/** The status of a GET that names the server as `host`. */
function statusFor(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

/** How a socket ended: the close code and reason, or the HTTP status when the upgrade was refused. */
function closeOf(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: String(reason) }));
    ws.on('unexpected-response', (_req, res) => resolve({ code: res.statusCode ?? 0, reason: '' }));
    ws.on('error', () => {});
  });
}

const codeOf = async (c: TestClient, op: Parameters<TestClient['request']>[0]): Promise<string> => {
  try {
    await c.request(op);
    return 'ok';
  } catch (e) {
    if (e instanceof RequestError) return e.code;
    throw e;
  }
};

const mode = (path: string) => statSync(path).mode & 0o777;

/** The status of a request without a body, by method. */
function statusOf(port: number, path: string, method: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

test('/healthz is read with GET like everything else: another method is refused', async () => {
  const { port } = await boot();
  assert.equal(await statusOf(port, '/healthz', 'GET'), 200);
  assert.equal(await statusOf(port, '/healthz', 'POST'), 405);
  assert.equal(await statusOf(port, '/healthz', 'DELETE'), 405);
});

test('stopping does not wait for a request that never finishes', async () => {
  const { d, home } = await boot();
  started.pop();
  after(() => rmSync(home, { recursive: true, force: true }));
  const socket = connectTcp(d.http.port, '127.0.0.1');
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  socket.on('error', () => {});
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  // a request whose body never comes in full: the server keeps the connection for the rest of it
  socket.write('POST /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\n\r\nhalf');
  await new Promise<void>((resolve) => socket.once('data', () => resolve()));
  const begun = Date.now();
  await d.stop();
  assert.ok(Date.now() - begun < 5000, `the stop took ${Date.now() - begun} ms`);
  await closed;
});

test('a daemon that cannot start leaves nothing behind: what its modules began is stopped, the database closed', async () => {
  const taken = createTcpServer();
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
  const address = taken.address();
  assert.ok(address && typeof address !== 'string');
  const home = mkdtempSync(join(tmpdir(), 'ezai-server-'));
  process.env.EZAI_HOME = home;
  process.env.EZAI_SECRETS = 'file';
  let app: App | undefined;
  const stops: string[] = [];
  try {
    await assert.rejects(
      startDaemon({
        config: defaultConfig(0),
        port: address.port,
        logger: silentLogger,
        update: { run: fakeGit().run, root: home },
        modules: [
          {
            name: 'probe',
            init(a) {
              app = a;
              a.onStop((mode) => void stops.push(mode));
            },
          },
        ],
      }),
      /EADDRINUSE/,
    );
    assert.deepEqual(stops, ['detach']);
    assert.equal(app?.db.isOpen, false);
  } finally {
    taken.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a request is answered only under a name the daemon is meant to be reached by', async () => {
  const { port, wsUrl } = await boot({ allowedOrigins: ['https://ezai.example'] });
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `LOCALHOST:${port}`, 'ezai.example'])
    assert.equal(await statusFor(port, '/healthz', host), 200, host);
  // a name re-pointed at 127.0.0.1 (DNS rebinding), and the right name on another port
  for (const host of [`evil.example:${port}`, 'evil.example', `127.0.0.1:${port + 1}`, `127.0.0.1.evil.example:${port}`])
    for (const path of ['/healthz', '/', `/preview/${'a'.repeat(24)}/a.html`])
      assert.equal(await statusFor(port, path, host), 403, `${host} ${path}`);
  assert.equal((await closeOf(new WebSocket(wsUrl, { headers: { host: `evil.example:${port}` } }))).code, 403);
});

test('a Host header with the default port of an allowed https origin is the same name; another port is not', async () => {
  const { port } = await boot({ allowedOrigins: ['https://mac.tailnet.example'] });
  const status = (host: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ port, path: '/healthz', headers: { host } }, (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
  assert.equal(await status('mac.tailnet.example:443'), 200);
  assert.equal(await status('mac.tailnet.example.'), 200);
  assert.equal(await status('MAC.tailnet.example.:443'), 200);
  assert.equal(await status('mac.tailnet.example.evil'), 403);
  assert.equal(await status('mac.tailnet.example:80'), 403);
  assert.equal(await status('mac.tailnet.example:8443'), 403);
});

test('the app reached through an allowed origin, such as a phone on a private network, may open its socket', async () => {
  const { port, wsUrl } = await boot({ allowedOrigins: ['https://mac.tailnet.example'] });
  const res = await new Promise<{ status: number; csp: string }>((resolve, reject) => {
    const req = request({ port, path: '/', headers: { host: 'mac.tailnet.example' } }, (r) => {
      r.resume();
      resolve({ status: r.statusCode ?? 0, csp: String(r.headers['content-security-policy'] ?? '') });
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(res.status, 200);
  assert.match(res.csp, /connect-src [^;]*wss:\/\/mac\.tailnet\.example/);
  // past the origin and Host checks: the wrong token is what closes it
  const ws = await closeCodeOf(wsUrl, {
    origin: 'https://mac.tailnet.example',
    headers: { host: 'mac.tailnet.example' },
    send: { op: 'auth', token: 'nope' },
  });
  assert.equal(ws, 4001);
});

test('an update of only the web app that changes the import map is allowed at once, without a restart', async (t) => {
  const web = mkdtempSync(join(tmpdir(), 'ezai-web-'));
  const page = (map: string) => writeFileSync(join(web, 'index.html'), `<script type="importmap">${map}</script>`);
  const hashOf = (map: string) => `'sha256-${createHash('sha256').update(map).digest('base64')}'`;
  page('{"imports":{}}');
  t.after(() => rmSync(web, { recursive: true, force: true }));
  const { port } = await boot({ webRoot: web });
  const csp = async () => (await fetch(`http://127.0.0.1:${port}/`)).headers.get('content-security-policy') ?? '';
  assert.ok((await csp()).includes(hashOf('{"imports":{}}')));
  page('{"imports":{"a":"/a.js"}}');
  utimesSync(join(web, 'index.html'), new Date(), new Date(Date.now() + 5000));
  assert.ok((await csp()).includes(hashOf('{"imports":{"a":"/a.js"}}')));
});

test('the origin "null" of sandboxed and file pages never opens a socket, even when a config lists it', async () => {
  const { wsUrl } = await boot({ allowedOrigins: ['null'] });
  assert.equal(await closeCodeOf(wsUrl, { origin: 'null' }), 403);
});

test('the web app reached over [::1] may open the socket', async () => {
  const { port, wsUrl } = await boot();
  // past the origin check: the wrong token is what closes it
  assert.equal(await closeCodeOf(wsUrl, { origin: `http://[::1]:${port}`, send: { op: 'auth', token: 'nope' } }), 4001);
  assert.equal(await closeCodeOf(wsUrl, { origin: `http://[::1]:${port + 1}` }), 403);
});

test('wrong tokens are rate limited, and that never keeps the main token out', async () => {
  let asked = 0;
  const td = await boot({
    extraTokens: () => {
      asked++;
      return null;
    },
  });
  for (let i = 0; i < 5; i++) assert.equal(await closeCodeOf(td.wsUrl, { send: { op: 'auth', token: `wrong-${i}` } }), 4001);
  assert.equal(asked, 5);
  // limited: a further token is refused without being looked up
  assert.equal(await closeCodeOf(td.wsUrl, { send: { op: 'auth', token: 'wrong-again' } }), 4001);
  assert.equal(asked, 5);
  const c = await connect(td);
  assert.equal((await c.request('hello')).protocol, 1);
  c.close();
});

test('behind Tailscale each forwarded address has its own limit, and none keeps the main token out', async () => {
  let asked = 0;
  const td = await boot({
    extraTokens: () => {
      asked++;
      return null;
    },
  });
  const from = (address: string) => ({ 'x-forwarded-for': address });
  for (let i = 0; i < 6; i++)
    assert.equal(await closeCodeOf(td.wsUrl, { headers: from('203.0.113.9'), send: { op: 'auth', token: `wrong-${i}` } }), 4001);
  assert.equal(asked, 5);
  // another client of the proxy, and this machine itself, are still asked
  assert.equal(await closeCodeOf(td.wsUrl, { headers: from('198.51.100.4'), send: { op: 'auth', token: 'wrong' } }), 4001);
  assert.equal(await closeCodeOf(td.wsUrl, { send: { op: 'auth', token: 'wrong' } }), 4001);
  assert.equal(asked, 7);
  const ok = await new Promise<string>((resolve) => {
    const ws = new WebSocket(td.wsUrl, { headers: from('203.0.113.9') });
    ws.on('open', () => ws.send(JSON.stringify({ op: 'auth', token: td.token })));
    ws.on('message', (data) => {
      resolve(JSON.parse(String(data)).ev);
      ws.close();
    });
    ws.on('close', (code) => resolve(`closed ${code}`));
  });
  assert.equal(ok, 'auth.ok');
});

test('frames sent right behind the auth frame wait for the token check instead of closing the socket', async () => {
  let release: (scopes: Scope[]) => void = () => {};
  const checked = new Promise<Scope[]>((resolve) => {
    release = resolve;
  });
  const td = await boot({ extraTokens: () => checked });
  const ws = new WebSocket(td.wsUrl);
  const frames: unknown[] = [];
  const closed = closeOf(ws);
  const two = new Promise<void>((resolve) => {
    ws.on('message', (data) => {
      frames.push(JSON.parse(String(data)));
      if (frames.length === 2) resolve();
    });
  });
  ws.on('open', () => {
    ws.send(JSON.stringify({ op: 'auth', token: 'slow' }));
    ws.send(JSON.stringify({ id: 1, op: 'hello' }));
    // the pong comes back after the server has read both frames: only then does the token check finish
    ws.ping();
  });
  ws.on('pong', () => release(['sessions']));
  const outcome = await Promise.race([two.then(() => 'answered'), closed.then((c) => `closed ${c.code}`)]);
  assert.equal(outcome, 'answered');
  assert.partialDeepStrictEqual(frames, [
    { ev: 'auth.ok', scopes: ['sessions'] },
    { id: 1, ok: true },
  ]);
  ws.close();
  await closed;
});

test('a frame that is no request is answered with an error event and the socket stays open', async () => {
  const td = await boot();
  const c = await connect(td);
  c.ws.send(JSON.stringify({ op: 'hello' }));
  c.ws.send(JSON.stringify({ id: 'one', op: 'hello' }));
  c.ws.send(JSON.stringify({ id: 7 }));
  for (let i = 0; i < 3; i++) assert.equal((await c.waitEvent('error')).message, 'frame needs numeric id and op');
  assert.ok(await c.request('hello'));
  c.close();
});

test('a token check that throws is a refused sign-in', async () => {
  const td = await boot({
    extraTokens: async () => {
      throw new Error('token store is down');
    },
  });
  // refused at once: 'auth timeout' would mean the socket was left hanging
  assert.deepEqual(await closeOf(openWith(td.wsUrl, 'some-token')), { code: 4001, reason: 'unauthorized' });
  // and the main token still gets in
  (await connect(td)).close();
});

function openWith(wsUrl: string, token: string): WebSocket {
  const ws = new WebSocket(wsUrl);
  ws.on('open', () => ws.send(JSON.stringify({ op: 'auth', token })));
  return ws;
}

test('a token gets the ops of its scopes; changing the installed software needs admin', async () => {
  const scopes: Record<string, Scope[]> = { 't-sessions': ['sessions'], 't-models': ['models'], 't-files': ['files'] };
  const td = await boot({ extraTokens: (t) => scopes[t] ?? null });
  const sessions = await connect(td, { token: 't-sessions' });
  const models = await connect(td, { token: 't-models' });
  const files = await connect(td, { token: 't-files' });
  try {
    assert.equal(await codeOf(sessions, 'update.status'), 'ok');
    assert.equal(await codeOf(sessions, 'update.apply'), 'forbidden');
    assert.equal(await codeOf(sessions, 'files.roots'), 'forbidden');
    assert.equal(await codeOf(sessions, 'audit.list'), 'forbidden');
    assert.equal(await codeOf(models, 'models.ollamaSetup'), 'forbidden');
    assert.equal(await codeOf(models, 'update.status'), 'forbidden');
    assert.equal(await codeOf(files, 'files.roots'), 'ok');
    assert.equal(await codeOf(files, 'update.apply'), 'forbidden');
    // hello is answered whatever the scopes
    assert.equal(await codeOf(files, 'hello'), 'ok');
  } finally {
    for (const c of [sessions, models, files]) c.close();
  }
});

test('importing a skill needs files and sessions: it reads the file roots and makes a skill', async () => {
  const scopes: Record<string, Scope[]> = { 't-sessions': ['sessions'], 't-files': ['files'], 't-both': ['files', 'sessions'] };
  const td = await boot({ extraTokens: (t) => scopes[t] ?? null });
  const src = join(td.home, 'my-skill');
  mkdirSync(src);
  writeFileSync(join(src, 'SKILL.md'), '---\nname: imported\ndescription: x\n---\nhi\n');
  const clients = await Promise.all(['t-sessions', 't-files', 't-both'].map((token) => connect(td, { token })));
  try {
    const codes = [];
    for (const c of clients) codes.push((await c.raw('skills.import', { path: src })).error?.code ?? 'ok');
    assert.deepEqual(codes, ['forbidden', 'forbidden', 'ok']);
  } finally {
    for (const c of clients) c.close();
  }
});

test('a rotated token takes effect in the running daemon: the old one is refused and its connections are closed', async () => {
  const td = await boot();
  const old = await connect(td);
  const oldClosed = closeOf(old.ws);
  process.env.EZAI_HOME = td.home;
  const fresh = rotateMainToken();
  assert.notEqual(fresh, td.token);
  assert.equal(await closeCodeOf(td.wsUrl, { send: { op: 'auth', token: td.token } }), 4001);
  assert.deepEqual(await oldClosed, { code: 4001, reason: 'token rotated' });
  const c = await connect(td, { token: fresh });
  assert.equal((await c.request('hello')).protocol, 1);
  c.close();
});

test('ezai token --rotate signs in once, so the daemon drops the old connections without waiting for anyone else', async (t) => {
  const td = await boot();
  // the CLI finds the daemon through the port in the config file
  saveConfig({ ...td.d.app.config, port: td.port });
  const old = await connect(td);
  const oldClosed = closeOf(old.ws);
  const printed = t.mock.method(console, 'log', () => {});
  const told = t.mock.method(console, 'error', () => {});
  await COMMANDS.token?.(['--rotate']);
  assert.equal((await oldClosed).code, 4001);
  assert.equal(printed.mock.calls[0]?.arguments[0], mainToken());
  assert.match(String(told.mock.calls[0]?.arguments[0]), /closed every connection/);
});

test('ezai token --rotate does not hand the new token to a port another user holds', async (t) => {
  const td = await boot();
  saveConfig({ ...td.d.app.config, port: td.port });
  const old = await connect(td);
  t.mock.method(
    listener,
    'tokenRefusal',
    async (url: string) => `The process listening on ${new URL(url).host} belongs to another user, so the token was not sent.`,
  );
  t.mock.method(console, 'log', () => {});
  const told = t.mock.method(console, 'error', () => {});
  await COMMANDS.token?.(['--rotate']);
  assert.match(String(told.mock.calls[0]?.arguments[0]), /belongs to another user/);
  // nobody signed in with the new token, so the daemon has not dropped the old connection yet
  assert.equal(old.ws.readyState, WebSocket.OPEN);
  old.close();
});

test('ezai open passes the browser a private page that redirects with the token, never the token itself, and removes it', async (t) => {
  const td = await boot();
  saveConfig({ ...td.d.app.config, port: td.port });
  const bin = mkdtempSync(join(tmpdir(), 'ezai-opener-'));
  after(() => rmSync(bin, { recursive: true, force: true }));
  const log = join(bin, 'log');
  const copy = join(bin, 'page');
  // records its arguments and keeps the page with its mode (cp -p, the same on BSD and GNU), as the browser would read it
  const opener = `#!/bin/sh\nprintf '%s\\n' "$*" > '${log}'\ncp -p "$1" '${copy}'\n`;
  for (const name of ['open', 'xdg-open']) writeFileSync(join(bin, name), opener, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  process.env.EZAI_OPEN_PAGE_MS = '1500';
  t.mock.method(console, 'log', () => {});
  try {
    assert.equal(await COMMANDS.open?.([]), 0);
  } finally {
    process.env.PATH = path;
    delete process.env.EZAI_OPEN_PAGE_MS;
  }
  const args = readFileSync(log, 'utf8').trimEnd();
  assert.ok(!args.includes(td.token), 'the token is on the command line');
  assert.match(args, new RegExp(`^${td.home}/open-[0-9a-f]+\\.html$`));
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  assert.match(readFileSync(copy, 'utf8'), new RegExp(`url=http://127\\.0\\.0\\.1:${td.port}/#token=${td.token}`));
  assert.equal(existsSync(args), false);
});

test('ezai open refuses when the port is not held by a daemon of this user', async (t) => {
  t.mock.method(listener, 'tokenRefusal', async () => 'No ezAI daemon of yours listens on 127.0.0.1:1, so the token was not sent.');
  const told = t.mock.method(console, 'error', () => {});
  assert.equal(await COMMANDS.open?.([]), 1);
  assert.match(String(told.mock.calls[0]?.arguments[0]), /No ezAI daemon of yours/);
});

test('a loopback daemon holds the port on [::1] too, so nobody else can answer `localhost` there', async () => {
  const { port } = await boot();
  const squatter = createTcpServer();
  const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
    squatter.once('error', resolve);
    squatter.listen(port, '::1', () => resolve(null));
  });
  squatter.close();
  assert.equal(err?.code, 'EADDRINUSE');
  assert.equal(
    await new Promise<number>((resolve, reject) =>
      request({ host: '::1', port, path: '/healthz', headers: { host: `[::1]:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
        .on('error', reject)
        .end(),
    ),
    200,
  );
});

test('bind "localhost" holds the port on both 127.0.0.1 and [::1]', async () => {
  const { port } = await boot({ bind: 'localhost' });
  for (const host of ['127.0.0.1', '::1']) {
    const squatter = createTcpServer();
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      squatter.once('error', resolve);
      squatter.listen(port, host, () => resolve(null));
    });
    squatter.close();
    assert.equal(err?.code, 'EADDRINUSE', host);
  }
  assert.equal(await statusFor(port, '/healthz', `localhost:${port}`), 200);
});

test('a daemon does not start when another process holds its port on [::1]', async () => {
  const squatter = createHttpServer();
  await new Promise<void>((resolve) => squatter.listen(0, '::1', () => resolve()));
  after(() => squatter.close());
  const home = mkdtempSync(join(tmpdir(), 'ezai-server-'));
  after(() => rmSync(home, { recursive: true, force: true }));
  process.env.EZAI_HOME = home;
  process.env.EZAI_SECRETS = 'file';
  const port = (squatter.address() as { port: number }).port;
  const config = defaultConfig(port);
  config.fileRoots = [home];
  await assert.rejects(
    // one that starts anyway is stopped, so the run ends
    startDaemon({ config, port, logger: silentLogger, update: { run: fakeGit().run, root: home } }).then((d) => d.stop()),
    new RegExp(`port ${port} is taken on ::1`),
  );
});

test('the token file is private again after every write and read', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ezai-token-'));
  after(() => rmSync(home, { recursive: true, force: true }));
  process.env.EZAI_HOME = home;
  const file = join(home, 'token');
  mainToken();
  assert.equal(mode(file), 0o600);
  chmodSync(file, 0o644);
  mainToken();
  assert.equal(mode(file), 0o600);
  chmodSync(file, 0o644);
  rotateMainToken();
  assert.equal(mode(file), 0o600);
});

test('a bind address outside the loopback list is refused before anything is opened, unless the caller says it is meant', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ezai-server-'));
  process.env.EZAI_HOME = home;
  process.env.EZAI_SECRETS = 'file';
  const config = defaultConfig(0);
  // not on the list, yet still loopback, so the test opens nothing to the network and raises no firewall prompt
  config.bind = '::ffff:127.0.0.1';
  const opts = { config, port: 0, logger: silentLogger, update: { run: fakeGit().run, root: home } };
  await assert.rejects(startDaemon(opts), /refusing to bind to ::ffff:127\.0\.0\.1: .*--i-know/);
  assert.deepEqual(readdirSync(home), []);
  const d = await startDaemon({ ...opts, allowNonLoopback: true });
  started.push({ d, home });
  assert.equal(await statusFor(d.http.port, '/healthz', `127.0.0.1:${d.http.port}`), 200);
});

test('a home that was made with open permissions is private once the daemon runs on it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ezai-open-home-'));
  chmodSync(home, 0o755);
  // the mode a file gets when nothing says otherwise, also where the umask of whoever runs the tests is stricter
  const umask = process.umask(0o022);
  try {
    await boot({ home });
  } finally {
    process.umask(umask);
  }
  assert.equal(mode(home), 0o700);
  assert.equal(mode(join(home, 'token')), 0o600);
  assert.equal(mode(join(home, 'ezai.db')), 0o600);
  assert.equal(mode(join(home, 'ezai.db-wal')), 0o600);
});

/** A request as it comes through Tailscale: another name, and the header a proxy adds. */
const fromAfar = (port: number, path: string, headers: Record<string, string> = {}, method = 'GET') =>
  new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
    const req = request(
      { port, path, method, headers: { host: 'mac.tailnet.example', 'x-forwarded-for': '203.0.113.9', ...headers } },
      (r) => {
        const parts: Buffer[] = [];
        r.on('data', (d) => parts.push(d));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(parts) }));
      },
    );
    req.on('error', reject);
    req.end();
  });

test('a browser elsewhere gets the app under an address with its version, which it may keep, and all modules at once', async () => {
  const { port } = await boot({ allowedOrigins: ['https://mac.tailnet.example'] });
  const page = await fromAfar(port, '/');
  const html = String(page.body);
  const base = /src="(\/v\/[0-9a-f]{12}\/)app\.js"/.exec(html)?.[1] ?? '';
  assert.ok(base);
  assert.equal(page.headers['cache-control'], 'no-cache');
  assert.doesNotMatch(html, /href="styles\/|"\/vendor\//);
  // the scripts in the page are the ones the policy allows
  for (const [, body = ''] of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g))
    assert.ok(String(page.headers['content-security-policy']).includes(createHash('sha256').update(body).digest('base64')));

  const ahead = [...html.matchAll(/rel="modulepreload" href="([^"]+)"/g)].map((m) => String(m[1]));
  assert.ok(ahead.length > 60, `${ahead.length} modules`);
  assert.ok(ahead.includes(`${base}core/ws.js`));
  assert.ok(!ahead.some((p) => p.endsWith('/master/metro.js')), 'what a view loads by itself later is not asked for');
  for (const path of [...ahead.slice(0, 5), `${base}styles/base.css`, `${base}vendor/marked.esm.js`]) {
    const file = await fromAfar(port, path);
    assert.equal(file.status, 200, path);
    assert.match(String(file.headers['cache-control']), /immutable/);
  }
  // a page of before an update still gets the file, but may not keep it under the old address
  const old = await fromAfar(port, '/v/000000000000/app.js');
  assert.equal(old.status, 200);
  assert.equal(old.headers['cache-control'], 'no-cache');
  for (const path of [`${base}tsconfig.json`, `${base}../../package.json`, `${base}%2e%2e/%2e%2e/package.json`, `${base}types/model.d.ts`])
    assert.notEqual((await fromAfar(port, path)).status, 200, path);

  // on this computer the page is as it is on disk
  assert.match(await (await fetch(`http://127.0.0.1:${port}/`)).text(), /src="app\.js"/);
});

test('files go compressed to a browser elsewhere, and not again when it has them', async () => {
  const { port } = await boot({ allowedOrigins: ['https://mac.tailnet.example'] });
  const plain = await fromAfar(port, '/app.js');
  assert.equal(plain.headers['content-encoding'], undefined);
  const br = await fromAfar(port, '/app.js', { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.ok(br.body.length < plain.body.length / 2);
  assert.deepEqual(brotliDecompressSync(br.body), plain.body);
  const gz = await fromAfar(port, '/app.js', { 'accept-encoding': 'gzip' });
  assert.deepEqual(gunzipSync(gz.body), plain.body);
  const again = await fromAfar(port, '/app.js', { 'if-none-match': String(br.headers.etag) });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  const head = await fromAfar(port, '/app.js', {}, 'HEAD');
  assert.equal(head.headers['content-length'], String(plain.body.length));
  assert.equal(head.body.length, 0);
});
