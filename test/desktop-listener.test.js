import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { test } from 'node:test';
import listener from '../desktop/listener.cjs';

const { canonical, listenerOwner, lsofListeners, ownerOf, procListeners, tokenRefusal } = listener;

// 127.0.0.1:7777 by uid 1001, [::1]:7777 by uid 1000, *:22 by root, and an established connection on 7777
const PROC_TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1E61 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 1 1 0000000000000000 100 0 0 10 0
   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1 0000000000000000 100 0 0 10 0
   2: 0100007F:1E61 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 3 1 0000000000000000 20 4 30 10 -1
`;
const PROC_TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:1E61 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4 1 0000000000000000 100 0 0 10 0
   1: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 5 1 0000000000000000 100 0 0 10 0
`;

test('listeners are read from /proc/net/tcp and tcp6, with their owners; only listening sockets count', () => {
  assert.deepEqual(procListeners(PROC_TCP), [
    { address: '127.0.0.1', port: 7777, uid: 1001 },
    { address: '0.0.0.0', port: 22, uid: 0 },
  ]);
  assert.deepEqual(procListeners(PROC_TCP6), [
    { address: '::1', port: 7777, uid: 1000 },
    { address: '127.0.0.1', port: 8080, uid: 1001 },
  ]);
});

test('listeners are read from lsof -F output', () => {
  const out = 'p12\nu501\nf12\nn127.0.0.1:7777\nf13\nn[::1]:7777\np99\nu0\nf4\nn*:7777\n';
  assert.deepEqual(lsofListeners(out), [
    { address: '127.0.0.1', port: 7777, uid: 501 },
    { address: '::1', port: 7777, uid: 501 },
    { address: '0.0.0.0', port: 7777, uid: 0 },
  ]);
  assert.equal(canonical('[0:0:0:0:0:0:0:1]'), '::1');
  assert.equal(canonical('::ffff:127.0.0.1'), '127.0.0.1');
});

test('the port is mine only when every socket a connection could reach is mine', () => {
  const all = [...procListeners(PROC_TCP), ...procListeners(PROC_TCP6)];
  assert.equal(ownerOf(all, ['::1'], 7777, 1000), 'mine');
  assert.equal(ownerOf(all, ['127.0.0.1'], 7777, 1000), 'foreign');
  assert.equal(ownerOf(all, ['127.0.0.1', '::1'], 7777, 1000), 'foreign');
  assert.equal(ownerOf(all, ['127.0.0.1'], 7778, 1000), 'none');
  // a wildcard listener of someone else reaches the loopback address too
  assert.equal(ownerOf(all, ['127.0.0.1'], 22, 1000), 'foreign');
});

test('the token is refused when another user holds the port, or nobody does', async () => {
  const linux = (/** @type {number} */ uid) => ({
    platform: 'linux',
    uid,
    read: async (/** @type {string} */ f) => (f.endsWith('6') ? PROC_TCP6 : PROC_TCP),
  });
  /** @param {string} url @param {Parameters<typeof tokenRefusal>[1]} io */
  const refusal = async (url, io) => (await tokenRefusal(url, io)) ?? '';
  assert.match(await refusal('http://127.0.0.1:7777', linux(1000)), /belongs to another user/);
  assert.equal(await tokenRefusal('http://127.0.0.1:7777', linux(1001)), null);
  assert.equal(await tokenRefusal('http://[::1]:7777', linux(1000)), null);
  assert.match(await refusal('ws://localhost:7777', linux(1000)), /another user/);
  assert.match(await refusal('http://127.0.0.1:9999', linux(1000)), /No ezAI daemon of yours/);
  const failing = { platform: 'darwin', lsof: async () => Promise.reject(new Error('spawn lsof ENOENT')) };
  assert.match(await refusal('http://127.0.0.1:7777', failing), /Could not check/);
  // a daemon elsewhere cannot be checked from here
  assert.equal(await tokenRefusal('https://ezai.example:443', linux(1000)), null);
});

test('on this machine a port I listen on is mine, and a free one is nobody', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  try {
    assert.equal(await listenerOwner(`http://127.0.0.1:${port}`), 'mine');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(await listenerOwner(`http://127.0.0.1:${port}`), 'none');
});
