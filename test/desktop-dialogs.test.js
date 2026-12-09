import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import dialogs from '../desktop/dialogs.cjs';

const { createDialogs, missingDialogEvents } = dialogs;

/** A webContents as Electron makes it: its own listeners on both private events, the first opening the message box. */
function fakeWc({ electron = ['-run-dialog', '-cancel-dialogs'] } = {}) {
  const wc = Object.assign(new EventEmitter(), {
    boxes: 0,
    isDestroyed: () => false,
    debugger: { isAttached: () => true, attach() {}, on() {}, sendCommand: async () => ({}) },
  });
  for (const name of electron)
    wc.on(name, () => {
      wc.boxes++;
    });
  return wc;
}

test('missingDialogEvents: names the private dialog events Electron no longer listens to', () => {
  assert.deepEqual(missingDialogEvents(fakeWc()), []);
  assert.deepEqual(missingDialogEvents(fakeWc({ electron: ['-run-dialog'] })), ['-cancel-dialogs']);
  assert.deepEqual(missingDialogEvents(fakeWc({ electron: [] })), ['-run-dialog', '-cancel-dialogs']);
});

test('takeOver: the panel answers a page dialog in place of the message box, and a cancel lets it go', () => {
  /** @type {string[]} */
  const changed = [];
  const d = createDialogs({ onChange: (sid) => changed.push(sid), log: () => assert.fail('no warning expected') });
  const wc = fakeWc();
  assert.equal(d.takeOver('s1', 't1', /** @type {any} */ (wc)), true);
  /** @type {boolean[]} */
  const answers = [];
  wc.emit(
    '-run-dialog',
    { dialogType: 'confirm', messageText: 'Sure?', frame: { origin: 'https://a.example' } },
    (/** @type {boolean} */ ok) => answers.push(ok),
  );
  assert.equal(wc.boxes, 0);
  const open = d.get('s1', 't1');
  assert.equal(open?.type, 'confirm');
  assert.equal(open?.origin, 'https://a.example');
  assert.deepEqual(changed, ['s1']);
  open?.answer(true);
  assert.deepEqual(answers, [true]);
  assert.equal(d.has('s1', 't1'), false);

  wc.emit('-run-dialog', { dialogType: 'alert', messageText: 'Hi' }, () => {});
  assert.equal(d.has('s1', 't1'), true);
  wc.emit('-cancel-dialogs');
  assert.equal(d.has('s1', 't1'), false);
});

test('takeOver: when Electron dropped a private event, its message box stays and the app says so once', () => {
  /** @type {string[]} */
  const logs = [];
  const d = createDialogs({ onChange: () => {}, log: (text) => logs.push(text), version: '99.0.0' });
  for (const tab of ['t1', 't2']) {
    const wc = fakeWc({ electron: ['-run-dialog'] });
    assert.equal(d.takeOver('s1', tab, /** @type {any} */ (wc)), false);
    wc.emit('-run-dialog', { dialogType: 'alert', messageText: 'Hi' }, () => {});
    assert.equal(wc.boxes, 1, 'Electron still shows it');
    assert.equal(d.has('s1', tab), false);
  }
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Electron 99\.0\.0/);
  assert.match(logs[0], /-cancel-dialogs/);
});
