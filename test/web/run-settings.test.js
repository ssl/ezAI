import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeDom, memoryStore, profile, session } from './helpers.js';

fakeDom();
const { createRunSettings } = await import('../../web/components/session/run-settings.js');
const { createSessionData } = await import('../../web/components/session/session-data.js');
const { MODES } = await import('../../web/core/constants.js');

test('the mode shortcut changes the session and is remembered for the next new session, as the menu is', async () => {
  const data = createSessionData(() => [profile()]);
  data.setSession(session({ permissionMode: 'ask' }));
  const store = memoryStore();
  /** @type {object[]} */
  const patches = [];
  const settings = createRunSettings({ data, store, loadModels: async () => {}, update: (patch) => patches.push(patch) });
  settings.cycleMode();
  const order = MODES.filter((m) => m !== 'bypass');
  const next = order[(order.indexOf('ask') + 1) % order.length];
  assert.deepEqual(patches, [{ permissionMode: next }]);
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(/** @type {{ mode?: string } | null} */ (await store.get('ui.last'))?.mode, next);
});
