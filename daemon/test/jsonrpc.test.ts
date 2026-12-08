import assert from 'node:assert/strict';
import test from 'node:test';
import { RpcError, RpcPeer } from '../src/lib/jsonrpc.ts';

function peerOn(script: string, handlers: ConstructorParameters<typeof RpcPeer>[1]): RpcPeer {
  return new RpcPeer({ command: process.execPath, args: ['-e', script], env: {}, jsonrpc: false }, handlers);
}

test('a notification handler that throws ends the connection with its error', async () => {
  const seen: string[] = [];
  let exited: (e: Error) => void = () => {};
  const exit = new Promise<Error>((resolve) => {
    exited = resolve;
  });
  // two notifications in one chunk, then the process stays alive
  const peer = peerOn(`process.stdout.write('{"method":"first"}\\n{"method":"second"}\\n'); setInterval(() => {}, 1000);`, {
    notification: (method) => {
      seen.push(method);
      throw new Error('handler broke');
    },
    exit: exited,
  });
  try {
    await assert.rejects(peer.request('anything', {}, 0), /handler broke/);
    assert.equal((await exit).message, 'handler broke');
    assert.equal(peer.closed, true);
    assert.deepEqual(seen, ['first']);
  } finally {
    peer.close();
  }
});

test('a request handler that throws answers the agent with an error', async () => {
  // asks, then repeats the answer it got as a notification
  const script = `
    process.stdout.write('{"id":7,"method":"ask"}\\n');
    process.stdin.once('data', (d) => process.stdout.write(JSON.stringify({ method: 'echo', params: JSON.parse(d) }) + '\\n'));
    setInterval(() => {}, 1000);`;
  let got: (params: unknown) => void = () => {};
  const answer = new Promise<unknown>((resolve) => {
    got = resolve;
  });
  const peer = peerOn(script, {
    request: () => {
      throw new Error('cannot do that');
    },
    notification: (_method, params) => got(params),
  });
  try {
    assert.deepEqual(await answer, { id: 7, error: { code: -32603, message: 'cannot do that' } });
  } finally {
    peer.close();
  }
});

/** Reads requests line by line and hands each to `answer(message, send)`. */
const server = (answer: string) => `
  const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    for (let at = buf.indexOf('\\n'); at >= 0; at = buf.indexOf('\\n')) {
      const m = JSON.parse(buf.slice(0, at));
      buf = buf.slice(at + 1);
      (${answer})(m, send);
    }
  });`;

test('answers find their own request, whatever order they come in', async () => {
  // holds the first request back until the second one is answered; an answer nobody asked for comes first
  const peer = peerOn(
    server(`(m, send) => {
      if (m.method === 'slow') { globalThis.held = m; return; }
      send({ id: 999, result: 'for nobody' });
      send({ id: m.id, result: { was: m.method, params: m.params } });
      send({ id: globalThis.held.id, result: { was: 'slow' } });
    }`),
    {},
  );
  try {
    const slow = peer.request('slow');
    const fast = peer.request('fast', { n: 1 });
    assert.deepEqual(await fast, { was: 'fast', params: { n: 1 } });
    assert.deepEqual(await slow, { was: 'slow' });
  } finally {
    peer.close();
  }
});

test('an error answer rejects the request with its code, message and data; the connection stays usable', async () => {
  const peer = peerOn(
    server(`(m, send) => {
      if (m.method === 'bad') send({ id: m.id, error: { code: -32000, message: 'not signed in', data: { hint: 'login' } } });
      else if (m.method === 'vague') send({ id: m.id, error: {} });
      else send({ id: m.id, result: 'fine' });
    }`),
    {},
  );
  try {
    await assert.rejects(peer.request('bad'), (e) => {
      assert.ok(e instanceof RpcError);
      assert.equal(e.code, -32000);
      assert.equal(e.message, 'not signed in');
      assert.deepEqual(e.data, { hint: 'login' });
      return true;
    });
    await assert.rejects(peer.request('vague'), (e) => e instanceof RpcError && e.code === -32603 && e.message === 'agent error');
    assert.equal(await peer.request('good'), 'fine');
  } finally {
    peer.close();
  }
});

test('a process that ends rejects every request still waiting, with the end of its stderr; later requests fail at once', async () => {
  let exited: (e: Error) => void = () => {};
  const exit = new Promise<Error>((resolve) => {
    exited = resolve;
  });
  const peer = peerOn(`process.stdin.once('data', () => { process.stderr.write('out of memory'); process.exit(3); });`, { exit: exited });
  const waiting = [peer.request('one', {}, 0), peer.request('two')];
  for (const w of waiting) await assert.rejects(w, /agent process ended \(3\): out of memory/);
  assert.match((await exit).message, /agent process ended \(3\)/);
  assert.equal(peer.closed, true);
  await assert.rejects(peer.request('three'), /agent process ended/);
});

test('a request that gets no answer in time is given up; a program that cannot be started rejects too', async () => {
  const silent = peerOn('setInterval(() => {}, 1000);', {});
  try {
    await assert.rejects(silent.request('ping', {}, 50), /ping did not answer in time/);
    assert.equal(silent.closed, false);
  } finally {
    silent.close();
  }
  const missing = new RpcPeer({ command: '/nonexistent/agent', args: [], env: {}, jsonrpc: true }, {});
  await assert.rejects(missing.request('ping'), /could not start \/nonexistent\/agent/);
});

test('with jsonrpc on, every line carries the version member', async () => {
  const peer = new RpcPeer(
    { command: process.execPath, args: ['-e', server('(m, send) => send({ id: m.id, result: m.jsonrpc })')], env: {}, jsonrpc: true },
    {},
  );
  try {
    assert.equal(await peer.request('version'), '2.0');
  } finally {
    peer.close();
  }
});
