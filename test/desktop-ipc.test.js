import assert from 'node:assert/strict';
import { test } from 'node:test';
import guards from '../desktop/guards.cjs';
import ipc from '../desktop/ipc.cjs';

const { isAppFrame, startDictation } = guards;
const { registerIpc } = ipc;
const DAEMON = 'http://127.0.0.1:7777';

/**
 * The IPC handlers of the app against stand-ins for Electron's ipcMain and Menu.
 * @param {string} platform
 */
function setUp(platform) {
  /** @type {Map<string, (e: unknown, ...args: unknown[]) => unknown>} */
  const handlers = new Map();
  /** @type {string[]} */
  const sent = [];
  registerIpc({
    fromApp: (e) => isAppFrame(/** @type {{ senderFrame: import('../desktop/guards.cjs').SenderFrame }} */ (e).senderFrame, DAEMON),
    tabs: /** @type {never} */ ({}),
    dialogs: /** @type {never} */ ({}),
    login: /** @type {never} */ ({}),
    cdpPort: 1,
    relaunch: () => {},
    windowAction: () => {},
    sendAction: (action) => sent.push(action),
    ipc: /** @type {never} */ ({
      handle: (/** @type {string} */ channel, /** @type {(e: unknown, ...args: unknown[]) => unknown} */ fn) => handlers.set(channel, fn),
      on: () => {},
    }),
    platform,
  });
  const dictate = handlers.get('ezai:dictate');
  if (!dictate) throw new Error('no ezai:dictate handler');
  return { dictate, sent };
}
const appFrame = { senderFrame: { url: `${DAEMON}/#/s/1`, parent: null } };

test('ezai:dictate sends Start Dictation for the app window on macOS', () => {
  const { dictate, sent } = setUp('darwin');
  assert.equal(dictate(appFrame), true);
  assert.deepEqual(sent, ['startDictation:']);
});

test('ezai:dictate with stop sends Stop Dictation', () => {
  const { dictate, sent } = setUp('darwin');
  assert.equal(dictate(appFrame, true), true);
  assert.deepEqual(sent, ['stopDictation:']);
});

test('ezai:dictate does nothing off macOS', () => {
  for (const platform of ['linux', 'win32']) {
    const { dictate, sent } = setUp(platform);
    assert.equal(dictate(appFrame), false);
    assert.deepEqual(sent, [], platform);
  }
});

test('ezai:dictate refuses a frame inside the app, another page and a frame that is gone', () => {
  const { dictate, sent } = setUp('darwin');
  for (const senderFrame of [
    { url: `${DAEMON}/`, parent: {} },
    { url: 'https://evil.example/', parent: null },
    { url: 'http://127.0.0.1:7777@evil.example/', parent: null },
    null,
  ])
    assert.throws(() => dictate({ senderFrame }), /not from the app window/);
  assert.deepEqual(sent, []);
});

test('startDictation is the macOS action and nothing else', () => {
  /** @type {string[]} */
  const sent = [];
  assert.equal(
    startDictation('darwin', (a) => sent.push(a)),
    true,
  );
  assert.equal(
    startDictation('linux', (a) => sent.push(a)),
    false,
  );
  assert.deepEqual(sent, ['startDictation:']);
});
