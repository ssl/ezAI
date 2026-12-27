import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { CONNECT_TIMEOUT_MS, EzClient, REQUEST_TIMEOUT_MS } from '../../web/core/ws.js';
import { setGlobal } from './helpers.js';

/** Stands in for the browser's WebSocket: the test plays the daemon. */
class FakeSocket {
  static OPEN = 1;
  /** @type {FakeSocket | null} the socket the client opened last */
  static last = null;
  readyState = 0;
  /** @type {unknown[]} the frames the client sent, parsed */
  sent = [];
  /** @type {(() => void) | null} */
  onopen = null;
  /** @type {((event: { data: string }) => void) | null} */
  onmessage = null;
  /** @type {((event: { code: number }) => void) | null} */
  onclose = null;
  /** @param {string} url */
  constructor(url) {
    this.url = url;
    FakeSocket.last = this;
  }
  /** @param {string} text */
  send(text) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  /** @param {unknown} frame what the daemon sends */
  receive(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  /** @param {string} text what arrives when it is no frame at all */
  receiveText(text) {
    this.onmessage?.({ data: text });
  }
  /** @param {number} code */
  drop(code) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

beforeEach(() => {
  setGlobal('WebSocket', FakeSocket);
  FakeSocket.last = null;
});

/** The socket the client under test opened. */
function lastSocket() {
  const socket = FakeSocket.last;
  assert.ok(socket, 'the client opened a socket');
  return socket;
}

/**
 * What a request or connect rejected with, for the predicates of assert.rejects.
 * @param {unknown} e
 */
function failure(e) {
  assert.ok(e instanceof Error);
  return { message: e.message, code: 'code' in e ? e.code : undefined, details: 'details' in e ? e.details : undefined };
}

async function connected() {
  const client = new EzClient('ws://test/ws', 'secret');
  const ready = client.connect();
  const socket = lastSocket();
  socket.open();
  socket.receive({ ev: 'auth.ok', scopes: ['admin'], clientId: 'c_1' });
  await ready;
  return { client, socket };
}

test('connect sends the token first and resolves on auth.ok', async () => {
  const { client, socket } = await connected();
  assert.deepEqual(socket.sent, [{ op: 'auth', token: 'secret' }]);
  assert.equal(client.status, 'open');
  assert.deepEqual(client.scopes, ['admin']);
  assert.equal(client.clientId, 'c_1');
});

test('a request resolves with the result of the answer that carries its id', async () => {
  const { client, socket } = await connected();
  const first = client.request('sessions.list');
  const second = client.request('sessions.get', { id: 's1' });
  assert.deepEqual(socket.sent.slice(1), [
    { id: 1, op: 'sessions.list', params: {} },
    { id: 2, op: 'sessions.get', params: { id: 's1' } },
  ]);
  socket.receive({ id: 2, ok: true, result: 'second' });
  socket.receive({ id: 1, ok: true, result: 'first' });
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
});

test('an error answer rejects with the code and details of the protocol error', async () => {
  const { client, socket } = await connected();
  const failing = client.request('sessions.get', { id: 'nope' });
  socket.receive({ id: 1, ok: false, error: { code: 'not_found', message: 'no such session', details: { id: 'nope' } } });
  await assert.rejects(failing, (e) => {
    const { message, code, details } = failure(e);
    assert.deepEqual(details, { id: 'nope' });
    return message === 'no such session' && code === 'not_found';
  });
});

test('events reach their own subscribers and the "*" subscribers; unsubscribing stops them', async () => {
  const { client, socket } = await connected();
  /** @type {[string, unknown][]} */
  const seen = [];
  const off = client.on('session.delta', (e) => seen.push(['delta', e.text]));
  // the payload types do not name `ev`, the frame that arrives carries it
  client.on('*', (e) => seen.push(['any', 'ev' in e ? e.ev : undefined]));
  socket.receive({ ev: 'session.delta', text: 'a' });
  off();
  socket.receive({ ev: 'session.delta', text: 'b' });
  assert.deepEqual(seen, [
    ['delta', 'a'],
    ['any', 'session.delta'],
    ['any', 'session.delta'],
  ]);
});

test('a subscriber that throws does not stop the others', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { client, socket } = await connected();
  let reached = false;
  // an event name this version of the app does not know
  /** @type {unknown} */
  const unknownName = 'x';
  const ev = /** @type {keyof ClientEvents} */ (unknownName);
  client.on(ev, () => {
    throw new Error('broken view');
  });
  client.on(ev, () => {
    reached = true;
  });
  socket.receive({ ev: 'x' });
  assert.equal(reached, true);
});

test('requests without a connection fail at once; open requests fail when the connection drops', async () => {
  const idle = new EzClient('ws://test/ws', 'secret');
  await assert.rejects(idle.request('sessions.list'), (e) => failure(e).code === 'unavailable');
  const { client, socket } = await connected();
  client.closedByUser = true; // no reconnect timer in this test
  const open = client.request('sessions.list');
  socket.drop(1006);
  await assert.rejects(open, (e) => failure(e).code === 'unavailable');
  assert.equal(client.status, 'closed');
});

test('a refused token rejects connect with 4001 and does not retry', async () => {
  const client = new EzClient('ws://test/ws', 'wrong');
  const ready = client.connect();
  lastSocket().open();
  lastSocket().drop(4001);
  await assert.rejects(ready, (e) => failure(e).code === 4001);
  assert.equal(client.status, 'unauthorized');
});

test('text that is no frame is skipped; the frames after it still arrive', async () => {
  const { client, socket } = await connected();
  const asked = client.request('sessions.list');
  for (const text of ['{"id":1,"ok":tr', 'null', '42', '']) assert.doesNotThrow(() => socket.receiveText(text), text);
  socket.receive({ id: 1, ok: true, result: 'still here' });
  assert.equal(await asked, 'still here');
});

test('a request without an answer fails after the deadline; a late answer is dropped, and timeoutMs 0 waits on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, socket } = await connected();
  const lost = client.request('sessions.list');
  const patient = client.request('update.apply', {}, { timeoutMs: 0 });
  t.mock.timers.tick(REQUEST_TIMEOUT_MS - 1);
  assert.equal(client.pending.size, 2, 'not before the deadline');
  t.mock.timers.tick(1);
  await assert.rejects(lost, (e) => failure(e).code === 'unavailable' && /sessions\.list/.test(failure(e).message));
  assert.doesNotThrow(() => socket.receive({ id: 1, ok: true, result: 'too late' }));
  t.mock.timers.tick(REQUEST_TIMEOUT_MS * 10);
  socket.receive({ id: 2, ok: true, result: 'done' });
  assert.equal(await patient, 'done');
});

test('an answer in time takes the deadline of its request away', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, socket } = await connected();
  const asked = client.request('sessions.list');
  socket.receive({ id: 1, ok: true, result: 'in time' });
  t.mock.timers.tick(REQUEST_TIMEOUT_MS);
  assert.equal(await asked, 'in time');
});

test('close() during the wait for a reconnect leaves the connection closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, socket } = await connected();
  socket.drop(1006);
  client.close();
  t.mock.timers.tick(60_000);
  assert.equal(FakeSocket.last, socket, 'no new socket was opened');
  assert.equal(client.status, 'closed');
});

test('a socket that never opens is given up, so the page can try again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new EzClient('ws://test/ws', 'secret');
  const ready = client.connect();
  t.mock.timers.tick(CONNECT_TIMEOUT_MS);
  await assert.rejects(ready, (e) => failure(e).code === 'unavailable');
  assert.equal(client.status, 'closed');
});

test('wake: a lost connection is made again at once, one that still answers is left alone, a dead one is replaced', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, socket } = await connected();
  client.wake();
  const ask = /** @type {{ id: number, op: string }} */ (socket.sent.at(-1));
  assert.equal(ask.op, 'hello');
  socket.receive({ id: ask.id, ok: true, result: {} });
  t.mock.timers.tick(6000);
  assert.equal(client.status, 'open');
  assert.equal(lastSocket(), socket);

  // the phone was away for long: the socket looks open and nothing comes back
  socket.close = () => {
    socket.readyState = 2;
  };
  client.wake();
  t.mock.timers.tick(6000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(client.status, 'closed');
  client.wake();
  t.mock.timers.tick(0);
  assert.notEqual(lastSocket(), socket);
  assert.equal(client.status, 'connecting');
});
