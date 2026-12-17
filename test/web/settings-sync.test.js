import assert from 'node:assert/strict';
import test from 'node:test';
import { createSettingsSync } from '../../web/core/settings-sync.js';

/** The compaction settings, which these tests leave as they are. */
const COMPACT = { autoCompact: true, autoCompactPercent: 80 };

/** A sync whose language loads finish only when the test says so, in any order. */
function setup() {
  /** @type {Settings} */
  let settings = { language: 'nl', theme: 'default-dark', ...COMPACT };
  /** @type {string[]} what happened, in order */
  const log = [];
  /** @type {(() => void)[]} one per language load that is still running */
  const finish = [];
  let loaded = 'nl';
  const sync = createSettingsSync({
    shown: settings,
    current: () => settings,
    set: (next) => {
      settings = next;
    },
    reloadLanguage: () => {
      const language = settings.language;
      log.push(`load ${language}`);
      return new Promise((resolve) =>
        finish.push(() => {
          loaded = language;
          resolve();
        }),
      );
    },
    reloadTheme: async () => void log.push(`theme ${settings.theme}`),
    redraw: () => log.push(`draw ${loaded}`),
  });
  return { sync, log, finish };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('settings that change neither the language nor the theme leave the shell alone', async () => {
  const { sync, log } = setup();
  await sync({ language: 'nl', theme: 'default-dark', approvalTimeoutSec: 30, ...COMPACT });
  assert.deepEqual(log, []);
});

test('another theme is loaded without drawing the shell again', async () => {
  const { sync, log } = setup();
  await sync({ language: 'nl', theme: 'default-light', ...COMPACT });
  assert.deepEqual(log, ['theme default-light']);
});

test('two language changes close together are loaded one after the other, so the last one is what stays on show', async () => {
  const { sync, log, finish } = setup();
  const first = sync({ language: 'en', theme: 'default-dark', ...COMPACT });
  await tick();
  const second = sync({ language: 'nl', theme: 'default-dark', ...COMPACT });
  await tick();
  // the second change waits for the first: its load has not started, so it cannot finish before it
  assert.deepEqual(log, ['load en']);
  finish[0]?.();
  await first;
  await tick();
  finish[1]?.();
  await second;
  assert.deepEqual(log, ['load en', 'draw en', 'load nl', 'draw nl']);
});

test('a load that fails is not an unhandled rejection, and the next change still works', async (t) => {
  /** @type {Settings} */
  let settings = { language: 'nl', theme: 'default-dark', ...COMPACT };
  let drawn = 0;
  let fail = true;
  const errors = t.mock.method(console, 'error', () => {});
  const sync = createSettingsSync({
    shown: settings,
    current: () => settings,
    set: (next) => {
      settings = next;
    },
    reloadLanguage: async () => {
      if (fail) throw new Error('no such language file');
    },
    reloadTheme: async () => {},
    redraw: () => drawn++,
  });
  await sync({ language: 'en', theme: 'default-dark', ...COMPACT });
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(drawn, 0);
  fail = false;
  await sync({ language: 'nl', theme: 'default-dark', ...COMPACT });
  await sync({ language: 'en', theme: 'default-dark', ...COMPACT });
  assert.equal(drawn, 1);
});
