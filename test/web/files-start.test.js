import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { fakeClient, fakeDom, loadTranslations, memoryStore } from './helpers.js';

const { el } = fakeDom();
const { filesView } = await import('../../web/components/files.js');
const { createState } = await import('../../web/core/ui.js');
before(() => loadTranslations('en'));

test('Files opens in the folder the last session was started in', async () => {
  /** @type {string[]} */
  const listed = [];
  const client = fakeClient({
    reply: (op, params) => {
      if (op === 'files.roots') return ['/w'];
      if (op === 'files.list' && 'path' in params) listed.push(String(params.path));
      return [];
    },
  });
  const dispose = filesView({}, el('div'), {
    client,
    store: memoryStore({ 'ui.last': { cwd: '/w/project', models: {} } }),
    state: createState(
      /** @type {AppState} */ ({
        profiles: [],
        sessions: [],
        settings: { language: 'en', theme: 't', autoCompact: true, autoCompactPercent: 80 },
        update: null,
        updating: false,
        memory: null,
        prompts: null,
        computer: null,
      }),
    ),
    config: {},
    reloadLanguage: async () => {},
    reloadTheme: async () => {},
    setHeader() {},
    setAccount() {},
    clearAccount() {},
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(listed, ['/w/project']);
  if (typeof dispose === 'function') dispose();
});
