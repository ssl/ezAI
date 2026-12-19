// What a request through Tailscale Serve or Funnel may reach: no previews, no session tools, no build details, bounded before sign-in.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect as tcp } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import {
  AUTH_MAX_ADDRESSES,
  AUTH_TIMEOUT_MS,
  addressKey,
  CLOSE_GRACE_MS,
  failureTable,
  isRemote,
  PENDING_MAX_PER_ADDRESS,
  PENDING_MAX_REMOTE,
  PRE_AUTH_MAX_FRAME,
} from '../src/core/server.ts';
import { toolToken } from '../src/core/token.ts';
import { closeCodeOf, connect, startTestDaemon, type TestClient, type TestDaemon, within } from './helpers.ts';

const NAME = 'ezai-mac.tail1234.ts.net';
let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.allowedOrigins = [`https://${NAME}`];
  });
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

/** The ways a proxied request shows itself; each one alone makes it remote. */
const PROXIED: Array<[string, Record<string, string>]> = [
  ['the tailnet name as Host', { host: NAME }],
  ['X-Forwarded-For', { 'x-forwarded-for': '203.0.113.9' }],
  ['Tailscale-Funnel-Request', { 'tailscale-funnel-request': '?1' }],
  ['Forwarded', { forwarded: 'for=203.0.113.9' }],
];

function get(
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: td.port, path, headers }, (res) => {
      let body = '';
      res.on('data', (d) => {
        body += d;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Signs in and resolves with the auth.ok frame, or with how the socket closed. */
function signIn(frame: object, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const ws = new WebSocket(td.wsUrl, { headers });
    ws.on('open', () => ws.send(JSON.stringify(frame)));
    ws.on('message', (data) => {
      resolve(JSON.parse(String(data)));
      ws.close();
    });
    ws.on('close', (code, reason) => resolve({ closed: code, reason: String(reason) }));
    ws.on('unexpected-response', (_req, res) => resolve({ closed: res.statusCode }));
    ws.on('error', () => {});
  });
}

test('isRemote: direct only from a loopback peer, without proxy or Tailscale headers, under a loopback name of the port', () => {
  const hosts = ['127.0.0.1:7777', 'localhost:7777', '[::1]:7777'];
  const req = (remoteAddress: string, headers: Record<string, string>) =>
    ({ socket: { remoteAddress }, headers }) as unknown as Parameters<typeof isRemote>[0];
  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1'])
    for (const host of hosts) assert.equal(isRemote(req(peer, { host }), hosts), false, `${peer} ${host}`);
  assert.equal(isRemote(req('127.0.0.1', { host: 'LOCALHOST:7777' }), hosts), false);
  assert.equal(isRemote(req('192.168.1.5', { host: '127.0.0.1:7777' }), hosts), true, 'another machine');
  assert.equal(isRemote(req('127.0.0.1', {}), hosts), true, 'no Host');
  assert.equal(isRemote(req('127.0.0.1', { host: '127.0.0.1:8888' }), hosts), true, 'another port');
  for (const [what, headers] of PROXIED)
    assert.equal(isRemote(req('127.0.0.1', { host: '127.0.0.1:7777', ...headers }), hosts), true, what);
  assert.equal(isRemote(req('127.0.0.1', { host: '127.0.0.1:7777', 'tailscale-user-login': 'me@x' }), hosts), true);
  assert.equal(isRemote(req('127.0.0.1', { host: '127.0.0.1:7777', 'x-real-ip': '1.2.3.4' }), hosts), true);
});

test('/healthz: version and commit only for this machine; a proxied request gets {ok:true}, never cached', async () => {
  const local = await get('/healthz');
  assert.equal(local.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(JSON.parse(local.body)).sort(), ['ok', 'protocol', 'rev', 'version']);
  for (const [what, headers] of PROXIED) {
    const r = await get('/healthz', headers);
    assert.equal(r.body, '{"ok":true}', what);
    assert.equal(r.headers['cache-control'], 'no-store', what);
  }
});

test('previews open only on this machine: a proxied request gets 404 for a good URL, and a remote client gets no URL', async () => {
  mkdirSync(join(td.home, 'page'), { recursive: true });
  writeFileSync(join(td.home, 'page/index.html'), '<p>hi</p>');
  const { url } = await c.request('files.preview', { path: join(td.home, 'page/index.html') });
  assert.equal((await get(url)).status, 200);
  for (const [what, headers] of PROXIED) {
    const r = await get(url, headers);
    assert.equal(r.status, 404, what);
    assert.equal(r.body, 'not found', what);
  }
  const remote = await connect({ wsUrl: td.wsUrl, token: td.token }, { origin: `https://${NAME}` });
  try {
    const r = await remote.raw('files.preview', { path: join(td.home, 'page/index.html') });
    assert.equal(r.ok, true, 'an Origin alone is no proxy');
  } finally {
    remote.close();
  }
  const proxied = await new Promise<Record<string, unknown>>((resolve) => {
    const ws = new WebSocket(td.wsUrl, { headers: { host: NAME, origin: `https://${NAME}` } });
    ws.on('open', () => ws.send(JSON.stringify({ op: 'auth', token: td.token })));
    ws.on('message', (data) => {
      const f = JSON.parse(String(data));
      if (f.ev === 'auth.ok') ws.send(JSON.stringify({ id: 1, op: 'files.preview', params: { path: join(td.home, 'page/index.html') } }));
      else if (f.id === 1) {
        resolve(f);
        ws.close();
      }
    });
  });
  assert.deepEqual(proxied.error, { code: 'forbidden', message: 'previews open only on this computer' });
});

test('a page preview serves its own folder, and below it only page assets: styles, scripts, pictures, fonts', async () => {
  const site = join(td.home, 'site');
  for (const dir of ['css', 'img/icons', 'config', 'docs']) mkdirSync(join(site, dir), { recursive: true });
  const files: Record<string, string> = {
    'index.html': '<link rel="stylesheet" href="css/a.css">',
    'notes.txt': 'beside the page',
    'css/a.css': 'p{}',
    'img/icons/x.svg': '<svg/>',
    'config/secrets.json': '{"key":1}',
    'config/app.yaml': 'k: v',
    'docs/readme.md': '# r',
    'docs/id_rsa': 'KEY',
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(site, name), text);
  const { url } = await c.request('files.preview', { path: join(site, 'index.html') });
  const status = async (name: string) => (await get(url.replace('index.html', name))).status;
  for (const name of ['notes.txt', 'css/a.css', 'img/icons/x.svg']) assert.equal(await status(name), 200, name);
  for (const name of ['config/secrets.json', 'config/app.yaml', 'docs/readme.md', 'docs/id_rsa'])
    assert.equal(await status(name), 404, name);
});

test('a session-tools token signs in only on a direct local connection', async () => {
  const sid = '00000000-0000-4000-8000-000000000001';
  const token = toolToken(td.app.toolKey(), sid);
  assert.deepEqual((await signIn({ op: 'auth', token })).scopes, ['session-tools']);
  for (const [what, headers] of PROXIED) {
    // each from an address of its own, so the refusals do not add up to a rate limit
    const r = await signIn(
      { op: 'auth', token },
      { 'x-forwarded-for': `198.51.100.${PROXIED.findIndex(([w]) => w === what) + 1}`, ...headers },
    );
    assert.deepEqual(r, { closed: 4001, reason: 'unauthorized' }, what);
  }
});

test('before sign-in a frame may be a few KB; once signed in, the large limit holds', async () => {
  const big = { op: 'auth', token: td.token, pad: 'x'.repeat(PRE_AUTH_MAX_FRAME) };
  assert.equal((await signIn(big)).closed, 1009);
  const fresh = await connect(td);
  try {
    const r = await within(fresh.raw('hello', { pad: 'x'.repeat(1024 * 1024) }), 5000, 'a large frame after sign-in');
    assert.equal(r.ok, true);
  } finally {
    fresh.close();
  }
});

test('remote sockets that have not signed in are capped per address and in all; this machine is never held back', async () => {
  const open: WebSocket[] = [];
  const opened = (headers: Record<string, string>) =>
    new Promise<number>((resolve) => {
      const ws = new WebSocket(td.wsUrl, { headers });
      ws.on('open', () => {
        open.push(ws);
        resolve(101);
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => {});
    });
  try {
    const one = { host: NAME, 'x-forwarded-for': '203.0.113.50' };
    for (let i = 0; i < PENDING_MAX_PER_ADDRESS; i++) assert.equal(await opened(one), 101);
    assert.equal(await opened(one), 503, 'one address');
    assert.equal(await opened({ host: NAME }), 101, 'no forwarded address: a bucket of its own');
    let n = PENDING_MAX_PER_ADDRESS + 1;
    for (let a = 0; n < PENDING_MAX_REMOTE; a++)
      for (let i = 0; i < PENDING_MAX_PER_ADDRESS && n < PENDING_MAX_REMOTE; i++, n++)
        assert.equal(await opened({ host: NAME, 'x-forwarded-for': `198.18.0.${a}` }), 101);
    assert.equal(await opened({ host: NAME, 'x-forwarded-for': '198.18.9.9' }), 503, 'all remote ones');
    const local = await connect(td);
    assert.equal((await local.request('hello')).protocol, 1);
    local.close();
    // one that signs in leaves room for the next
    const first = open[0];
    if (!first) throw new Error('no socket');
    const ok = new Promise<string>((resolve) => first.once('message', (d) => resolve(JSON.parse(String(d)).ev)));
    first.send(JSON.stringify({ op: 'auth', token: td.token }));
    assert.equal(await ok, 'auth.ok');
    assert.equal(await opened(one), 101);
  } finally {
    for (const ws of open) ws.terminate();
  }
  // the server counts a closed socket out once its close arrives
  for (let i = 0; i < 50 && (await opened({ host: NAME, 'x-forwarded-for': '203.0.113.50' })) !== 101; i++)
    await new Promise((r) => setTimeout(r, 20));
  for (const ws of open) ws.terminate();
});

/** A WebSocket opened by hand that never answers a close frame, like a client that wants to hold its slot. */
function stubborn(headers: Record<string, string>, frame?: object): Promise<{ status: number; closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const s = tcp(td.port, '127.0.0.1', () => {
      const lines = Object.entries({ host: NAME, ...headers }).map(([k, v]) => `${k}: ${v}\r\n`);
      s.write(
        `GET /ws HTTP/1.1\r\n${lines.join('')}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      );
    });
    const closed = new Promise<number>((done) => s.on('close', () => done(Date.now())));
    s.once('data', (d) => {
      const status = Number(/^HTTP\/1\.1 (\d+)/.exec(String(d))?.[1] ?? 0);
      if (status === 101 && frame) {
        // one masked text frame (a zero mask leaves the payload as it is)
        const body = Buffer.from(JSON.stringify(frame));
        s.write(Buffer.concat([Buffer.from([0x81, 0x80 | body.length, 0, 0, 0, 0]), body]));
      }
      resolve({ status, closed });
    });
    s.on('error', reject);
  });
}

test('a refused socket frees its slot at once and is cut off soon, also when it ignores the close frame', async () => {
  const from = { 'x-forwarded-for': '203.0.113.77' };
  const start = Date.now();
  const silent = [];
  for (let i = 0; i < PENDING_MAX_PER_ADDRESS; i++) silent.push(await stubborn(from));
  assert.ok(silent.every((s) => s.status === 101));
  assert.equal((await stubborn(from)).status, 503, 'full');
  await new Promise((r) => setTimeout(r, AUTH_TIMEOUT_MS + 200));
  const next = await stubborn(from);
  assert.equal(next.status, 101, 'free right after the auth timeout');
  const cut = Math.max(...(await Promise.all(silent.map((s) => s.closed)))) - start;
  assert.ok(cut < AUTH_TIMEOUT_MS + CLOSE_GRACE_MS + 1000, `cut off after ${cut} ms`);

  const wrong = { 'x-forwarded-for': '203.0.113.78' };
  const refused = [];
  for (let i = 0; i < PENDING_MAX_PER_ADDRESS; i++) refused.push(await stubborn(wrong, { op: 'auth', token: `wrong-${i}` }));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await stubborn(wrong)).status, 101, 'a wrong token frees the slot at once');
  const t = Date.now();
  await Promise.all(refused.map((s) => s.closed));
  assert.ok(Date.now() - t < CLOSE_GRACE_MS + 1000);
});

test('IPv6 addresses count by their /64, for the socket cap and for wrong tokens', async () => {
  assert.equal(addressKey('2001:db8:1:2::a'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:0DB8:0001:0002:ffff:1:2:3'), '2001:db8:1:2::/64');
  assert.equal(addressKey('fe80::1%en0'), 'fe80:0:0:0::/64');
  assert.equal(addressKey('::ffff:203.0.113.5'), '203.0.113.5');
  assert.equal(addressKey('203.0.113.5'), '203.0.113.5');
  const open = [];
  for (let i = 0; i < PENDING_MAX_PER_ADDRESS; i++) open.push(await stubborn({ 'x-forwarded-for': `2001:db8:1:2::${i + 1}` }));
  assert.ok(open.every((s) => s.status === 101));
  assert.equal((await stubborn({ 'x-forwarded-for': '2001:db8:1:2:abcd::9' })).status, 503, 'same /64');
  assert.equal((await stubborn({ 'x-forwarded-for': '2001:db8:1:3::1' })).status, 101, 'another /64');

  for (let i = 0; i < 5; i++)
    assert.equal(
      await closeCodeOf(td.wsUrl, {
        headers: { host: NAME, 'x-forwarded-for': `2001:db8:5:6::${i + 1}` },
        send: { op: 'auth', token: `wrong-${i}` },
      }),
      4001,
    );
  const { code } = await c.request('devices.pair');
  const pair = (address: string) => signIn({ op: 'auth', pair: code }, { host: NAME, 'x-forwarded-for': address });
  assert.equal((await pair('2001:db8:5:6:ffff::1')).closed, 4001, 'limited: another address of the /64');
  const paired = await pair('2001:db8:5:7::1');
  assert.equal(paired.ev, 'auth.ok', 'another /64');
  const [d] = await c.request('devices.list');
  await c.request('devices.remove', { id: d?.id ?? '' });
});

test('a JSON array frame closes as an invalid frame', async () => {
  for (const frame of [[1, 2, 3], []]) {
    const r = await new Promise<{ code: number; reason: string }>((resolve) => {
      const ws = new WebSocket(td.wsUrl);
      ws.on('open', () => ws.send(JSON.stringify(frame)));
      ws.on('close', (code, reason) => resolve({ code, reason: String(reason) }));
      ws.on('error', () => {});
    });
    assert.deepEqual(r, { code: 4002, reason: 'invalid frame' });
  }
});

test('the failure table drops the address that failed longest ago, and one that fails again moves to the end', () => {
  const t = failureTable(3);
  for (const ip of ['a', 'b', 'c']) t.fail(ip);
  t.fail('a');
  t.fail('d');
  assert.deepEqual(t.addresses(), ['c', 'a', 'd']);
  assert.equal(AUTH_MAX_ADDRESSES, 10_000);
  // five failures limit an address, also after the table moved it
  const l = failureTable(3);
  for (let i = 0; i < 5; i++) l.fail('x');
  l.fail('y');
  assert.equal(l.limited('x'), true);
  assert.equal(l.limited('y'), false);
});

test('a remote request without X-Forwarded-For shares no rate limit with this machine', async () => {
  for (let i = 0; i < 6; i++)
    assert.equal(await closeCodeOf(td.wsUrl, { headers: { host: NAME }, send: { op: 'auth', token: `wrong-${i}` } }), 4001);
  const sid = '00000000-0000-4000-8000-000000000002';
  assert.deepEqual((await signIn({ op: 'auth', token: toolToken(td.app.toolKey(), sid) })).scopes, ['session-tools']);
});

test('static files: no build-only or hidden files, framing denied, no repeated connect-src entry', async () => {
  // as in a config that lists the loopback origin of its own port
  td.app.config.allowedOrigins.push(`http://127.0.0.1:${td.port}`);
  // any case: macOS finds /TSCONFIG.JSON as tsconfig.json
  for (const path of [
    '/tsconfig.json',
    '/types/globals.d.ts',
    '/types/model.d.ts',
    '/.hidden',
    '/TSCONFIG.JSON',
    '/Types/globals.d.ts',
    '/types/Model.D.TS',
  ])
    assert.equal((await get(path)).status, 404, path);
  const page = await get('/');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  const connectSrc = /connect-src ([^;]+);/.exec(String(page.headers['content-security-policy']))?.[1]?.split(' ') ?? [];
  assert.ok(connectSrc.length > 2);
  assert.deepEqual(connectSrc, [...new Set(connectSrc)]);
  assert.equal((await get('/app.js')).status, 200);
  assert.equal((await get('/i18n/en.json')).status, 200);
  td.app.config.allowedOrigins.pop();
});

test('an upgrade to a path that is no URL is refused and the daemon keeps running', async () => {
  const { connect: tcp } = await import('node:net');
  const td = await startTestDaemon();
  try {
    for (const path of ['//x:99999', '//[::1', '//%zz:1/ws']) {
      const reply = await new Promise<string>((resolve, reject) => {
        const s = tcp(td.port, '127.0.0.1', () => {
          s.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${td.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
          );
        });
        let got = '';
        s.on('data', (d) => {
          got += d;
        });
        s.on('close', () => resolve(got));
        s.on('error', reject);
      });
      assert.match(reply, /^HTTP\/1\.1 403/, path);
    }
    const res = await fetch(`http://127.0.0.1:${td.port}/healthz`);
    assert.equal(res.status, 200);
  } finally {
    await td.stop();
  }
});
