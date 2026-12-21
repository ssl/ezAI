import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { fake, fakeClient, fakeDom, loadTranslations, memoryStore } from './helpers.js';

const { el } = fakeDom();
const { filesView } = await import('../../web/components/files.js');
const { createState } = await import('../../web/core/ui.js');
before(() => loadTranslations('en'));

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('the answer for a folder the user already left does not replace the list of the folder on show', async () => {
  /** @type {Map<string, (entries: FileEntry[]) => void>} listings the daemon still owes, by path */
  const owed = new Map();
  const client = fakeClient({
    reply: (op, params) => {
      if (op === 'files.roots') return ['/w'];
      if (op !== 'files.list' || !('path' in params)) return {};
      const path = String(params.path);
      return new Promise((resolve) => owed.set(path, resolve));
    },
  });
  const outlet = el('div');
  const dispose = filesView({}, outlet, {
    client,
    store: memoryStore(),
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
  const view = fake(outlet);
  const names = () => view.parts('file-name').map((n) => n.textContent);
  /** @type {FileEntry} */
  const sub = { name: 'sub', path: '/w/sub', type: 'dir', size: 0, mtime: '2026-01-01T00:00:00.000Z' };
  /** @param {string} part */
  const click = (part) => {
    for (const fn of view.parts(part)[0]?.listeners.click ?? []) fn({ stopPropagation() {} });
  };
  await tick();
  owed.get('/w')?.([sub]);
  await tick();
  assert.deepEqual(names(), ['sub']);

  // into the folder and straight back up: the folder answers last
  click('file-open');
  await tick();
  click('files-up');
  await tick();
  owed.get('/w')?.([sub]);
  await tick();
  owed.get('/w/sub')?.([{ ...sub, name: 'inner.txt', path: '/w/sub/inner.txt', type: 'file', size: 1 }]);
  await tick();
  assert.deepEqual(names(), ['sub'], 'the list belongs to /w, the folder in the breadcrumb');
  if (typeof dispose === 'function') dispose();
});
