// Signing in a phone with a one-time pairing code: its own revocable token, stored hashed, ended by `ezai token --rotate`.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { rotateMainToken, toolToken } from '../src/core/token.ts';
import { deviceName, PAIRING_TTL_MS } from '../src/modules/devices.ts';
import { connect, killSessionHosts, startTestDaemon, type TestClient, type TestDaemon, within } from './helpers.ts';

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
  assert.equal(heard.devices[0]?.name, 'iPhone Safari');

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
  assert.partialDeepStrictEqual(listed[0], { name: 'iPhone Safari', userAgent: IPHONE, current: true });
  const mine = await c.request('devices.list');
  assert.equal(mine[0]?.current, false, 'the main token is no device');
  assert.ok(Date.parse(mine[0]?.lastSeenAt ?? '') >= Date.parse(mine[0]?.createdAt ?? ''));

  const db = new DatabaseSync(join(td.home, 'ezai.db'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM devices').all();
    const text = JSON.stringify(rows);
    const secret = device.slice('ezd_'.length + 16 + 1);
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

/** Sends a request on a signed-in socket: the result, or the error code. */
function ask(ws: WebSocket, op: string, params: object = {}): Promise<{ result?: unknown; error?: string }> {
  return new Promise((resolve) => {
    const id = Math.floor(Math.random() * 1e9);
    const on = (data: unknown) => {
      const f = JSON.parse(String(data));
      if (f.id !== id) return;
      ws.off('message', on);
      resolve(f.ok ? { result: f.result } : { error: f.error?.code });
    };
    ws.on('message', on);
    ws.send(JSON.stringify({ id, op, params }));
  });
}
const pairDevice = async () => {
  const paired = await signIn({ op: 'auth', pair: (await c.request('devices.pair')).code });
  if (!paired.ws) throw new Error('not paired');
  return { ws: paired.ws, token: String(paired.ok?.token), id: String(paired.ok?.token).slice(4, 20) };
};

test('a pairing code made before a rotation is refused after it, also before the daemon noticed the rotation', async () => {
  const early = (await c.request('devices.pair')).code;
  const late = (await c.request('devices.pair')).code;
  process.env.EZAI_HOME = td.home;
  token = rotateMainToken();
  // right away, before the daemon heard of the new token
  assert.equal(td.app.services.devices?.redeem(early, IPHONE), null);
  await within(closeOf(c.ws), 5000, 'the old main connection closing');
  c = await connect(td, { token });
  assert.deepEqual(await signIn({ op: 'auth', pair: late }), { closed: 4001, reason: 'unauthorized' });
  assert.deepEqual(await c.request('devices.list'), []);
});

test('only this computer or the access token makes pairing codes; a device lists the devices and removes only itself', async () => {
  const one = await pairDevice();
  const two = await pairDevice();
  assert.equal((await ask(one.ws, 'devices.pair')).error, 'forbidden', 'a device makes no more devices');
  const listed = (await ask(one.ws, 'devices.list')).result as Array<{ id: string; current: boolean }>;
  assert.deepEqual(
    listed.map((d) => [d.id, d.current]),
    [
      [one.id, true],
      [two.id, false],
    ],
  );
  assert.equal((await ask(one.ws, 'devices.remove', { id: two.id })).error, 'forbidden', 'a stolen phone cannot remove the others');

  const remote = await signIn({ op: 'auth', token });
  if (!remote.ws) throw new Error('no socket');
  assert.equal(typeof (await ask(remote.ws, 'devices.pair')).result, 'object', 'the access token from afar');
  remote.ws.close();

  // its own connection closes before the reply
  const closed = closeOf(one.ws);
  void ask(one.ws, 'devices.remove', { id: one.id });
  assert.equal((await within(closed, 5000, 'signing itself out')).reason, 'device removed');
  assert.deepEqual(
    (await c.request('devices.list')).map((d) => d.id),
    [two.id],
  );
  await c.request('devices.remove', { id: two.id });
  two.ws.close();
});

test('a rotation or a hand edit of the token file closes the old connections without waiting for a sign-in', async () => {
  const device = await pairDevice();
  const closed = [closeOf(c.ws), closeOf(device.ws)];
  process.env.EZAI_HOME = td.home;
  token = rotateMainToken();
  for (const p of closed) assert.equal((await within(p, 5000, 'closing after the rotation')).reason, 'token rotated');

  c = await connect(td, { token });
  const tool = await connect(td, { token: toolToken(td.app.toolKey(), '00000000-0000-4000-8000-000000000003') });
  const again = [closeOf(c.ws), closeOf(tool.ws)];
  token = 'edited-by-hand';
  writeFileSync(join(td.home, 'token'), `${token}\n`);
  for (const p of again) assert.equal((await within(p, 5000, 'closing after the edit')).reason, 'token rotated');
  c = await connect(td, { token });
});

test('a device is named by its browser and system', () => {
  assert.equal(deviceName(IPHONE), 'iPhone Safari');
  assert.equal(
    deviceName('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36'),
    'Android Chrome',
  );
  assert.equal(
    deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/130.0 Mobile Safari/604.1'),
    'iPhone Chrome',
  );
  assert.equal(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0; rv:130.0) Gecko/20100101 Firefox/130.0'), 'Mac Firefox');
  assert.equal(deviceName('curl/8'), '');
});
