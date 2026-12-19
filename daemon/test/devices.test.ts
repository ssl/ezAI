// Signing in a phone with a one-time pairing code: its own revocable token, stored hashed, ended by `ezai token --rotate`.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { rotateMainToken } from '../src/core/token.ts';
import { deviceName, PAIRING_TTL_MS } from '../src/modules/devices.ts';
import { connect, killSessionHosts, startTestDaemon, type TestClient, type TestDaemon } from './helpers.ts';

const NAME = 'ezai-mac.tail1234.ts.net';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
let td: TestDaemon;
let c: TestClient;
let token: string;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.allowedOrigins = [`https://${NAME}`];
  });
  token = td.token;
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop('stop', true);
  killSessionHosts(td.home);
});

let nextAddress = 1;
/** A phone through Tailscale: the tailnet name as Host, an address of its own, a user agent. */
const phone = () => ({ host: NAME, origin: `https://${NAME}`, 'x-forwarded-for': `203.0.113.${nextAddress++}`, 'user-agent': IPHONE });

/** Signs in; resolves with the auth.ok frame and the open socket, or with how it closed. */
function signIn(
  frame: object,
  headers: Record<string, string> = phone(),
): Promise<{ ok?: Record<string, unknown>; ws?: WebSocket; closed?: number; reason?: string }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(td.wsUrl, { headers });
    ws.on('open', () => ws.send(JSON.stringify(frame)));
    ws.once('message', (data) => resolve({ ok: JSON.parse(String(data)), ws }));
    ws.on('close', (code, reason) => resolve({ closed: code, reason: String(reason) }));
    ws.on('error', () => {});
  });
}
const closeOf = (ws: WebSocket) =>
  new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: String(reason) })));

test('a pairing code is long, random and good for ten minutes', async () => {
  const a = await c.request('devices.pair');
  const b = await c.request('devices.pair');
  assert.match(a.code, /^[\w-]{22}$/);
  assert.notEqual(a.code, b.code);
  const left = Date.parse(a.expiresAt) - Date.now();
  assert.ok(left > PAIRING_TTL_MS - 5000 && left <= PAIRING_TTL_MS, `${left}`);
});

test('a phone pairs once with a code, gets a device token of its own and signs in with it; only its hash is stored', async () => {
  const { code } = await c.request('devices.pair');
  const paired = await signIn({ op: 'auth', pair: code });
  const device = String(paired.ok?.token ?? '');
  assert.equal(paired.ok?.ev, 'auth.ok');
  assert.deepEqual(paired.ok?.scopes, ['admin']);
  assert.match(device, /^ezd_[0-9a-f]{16}_[\w-]{43}$/);
  assert.notEqual(device, token);
  paired.ws?.close();
  const heard = await c.waitEvent('devices.updated', (e) => e.devices.length === 1);
  assert.equal(heard.devices[0]?.name, 'Safari · iPhone');

  assert.deepEqual(await signIn({ op: 'auth', pair: code }), { closed: 4001, reason: 'unauthorized' }, 'used once');

  const again = await signIn({ op: 'auth', token: device });
  assert.deepEqual(again.ok?.scopes, ['admin']);
  const ws = again.ws;
  if (!ws) throw new Error('no socket');
  const listed = await new Promise<Record<string, unknown>[]>((resolve) => {
    ws.on('message', (data) => resolve(JSON.parse(String(data)).result));
    ws.send(JSON.stringify({ id: 1, op: 'devices.list' }));
  });
  ws.close();
  assert.equal(listed.length, 1);
  assert.partialDeepStrictEqual(listed[0], { name: 'Safari · iPhone', userAgent: IPHONE, current: true });
  const mine = await c.request('devices.list');
  assert.equal(mine[0]?.current, false, 'the main token is no device');
  assert.ok(Date.parse(mine[0]?.lastSeenAt ?? '') >= Date.parse(mine[0]?.createdAt ?? ''));

  const db = new DatabaseSync(join(td.home, 'ezai.db'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM devices').all();
    const text = JSON.stringify(rows);
    const secret = device.split('_')[2] ?? '';
    assert.ok(secret.length === 43 && !text.includes(secret), 'the secret is not stored');
    assert.match(String(rows[0]?.hash), /^[0-9a-f]{64}$/);
  } finally {
    db.close();
  }
  await c.request('devices.remove', { id: mine[0]?.id ?? '' });
});

test('an expired code is refused, and wrong codes count against the address like wrong tokens', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { code } = await c.request('devices.pair');
  t.mock.timers.tick(PAIRING_TTL_MS + 1);
  assert.equal((await signIn({ op: 'auth', pair: code })).closed, 4001);
  t.mock.timers.reset();

  const from = phone();
  for (let i = 0; i < 5; i++) assert.equal((await signIn({ op: 'auth', pair: `wrong-${i}` }, from)).closed, 4001);
  const fresh = await c.request('devices.pair');
  assert.equal((await signIn({ op: 'auth', pair: fresh.code }, from)).closed, 4001, 'limited: not looked at');
  assert.equal((await signIn({ op: 'auth', pair: fresh.code })).ok?.ev, 'auth.ok', 'another address, and the code was not used up');
  const [d] = await c.request('devices.list');
  await c.request('devices.remove', { id: d?.id ?? '' });
});

test('removing a device closes its connections and refuses its token', async () => {
  const { code } = await c.request('devices.pair');
  const paired = await signIn({ op: 'auth', pair: code });
  const device = String(paired.ok?.token);
  const ws = paired.ws;
  if (!ws) throw new Error('no socket');
  const closed = closeOf(ws);
  const [listed] = await c.request('devices.list');
  if (!listed) throw new Error('no device');
  assert.deepEqual(await c.request('devices.remove', { id: listed.id }), []);
  assert.deepEqual(await closed, { code: 4001, reason: 'device removed' });
  await c.waitEvent('devices.updated', (e) => e.devices.length === 0);
  assert.equal((await signIn({ op: 'auth', token: device })).closed, 4001);
  assert.equal((await c.raw('devices.remove', { id: listed.id })).error?.code, 'not_found');
});

test('ezai token --rotate ends every device: open ones are closed, tokens refused, also for a daemon that was not running', async () => {
  const one = await signIn({ op: 'auth', pair: (await c.request('devices.pair')).code });
  const oneToken = String(one.ok?.token);
  const ws = one.ws;
  if (!ws) throw new Error('no socket');
  const closed = closeOf(ws);
  process.env.EZAI_HOME = td.home;
  token = rotateMainToken();
  c.close();
  c = await connect(td, { token });
  assert.equal((await closed).reason, 'token rotated');
  assert.equal((await signIn({ op: 'auth', token: oneToken })).closed, 4001);
  assert.deepEqual(await c.request('devices.list'), []);

  // paired, then rotated while the daemon is down: gone at the next start
  const two = await signIn({ op: 'auth', pair: (await c.request('devices.pair')).code });
  const twoToken = String(two.ok?.token);
  two.ws?.close();
  c.close();
  await td.stop('detach');
  process.env.EZAI_HOME = td.home;
  token = rotateMainToken();
  td = await startTestDaemon(undefined, { home: td.home });
  c = await connect(td, { token });
  assert.equal((await signIn({ op: 'auth', token: twoToken })).closed, 4001);
  const db = new DatabaseSync(join(td.home, 'ezai.db'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM devices').get()?.n, 0);
  } finally {
    db.close();
  }
});

test('a device is named by its browser and system', () => {
  assert.equal(deviceName(IPHONE), 'Safari · iPhone');
  assert.equal(
    deviceName('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36'),
    'Chrome · Android',
  );
  assert.equal(
    deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/130.0 Mobile Safari/604.1'),
    'Chrome · iPhone',
  );
  assert.equal(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0; rv:130.0) Gecko/20100101 Firefox/130.0'), 'Firefox · Mac');
  assert.equal(deviceName('curl/8'), '');
});
