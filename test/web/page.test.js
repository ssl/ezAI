import assert from 'node:assert/strict';
import test from 'node:test';
import { fake, fakeDom } from './helpers.js';

fakeDom();
const { emptyState, joinMeta, pageShell, removeItem, rowSwitch, shortPath } = await import('../../web/core/page.js');

test('joinMeta: commas only between the parts that are there', () => {
  assert.deepEqual(joinMeta(['a', null, '', false, 'b', 'c']), ['a', ', ', 'b', ', ', 'c']);
  assert.deepEqual(joinMeta([null, 'only']), ['only']);
  assert.deepEqual(joinMeta([]), []);
});

test('shortPath: the home folder as ~, and the middle of a long path left out', () => {
  assert.equal(shortPath('/Users/el'), '~');
  assert.equal(shortPath('/home/el/work'), '~/work');
  assert.equal(shortPath('/Users/el/a/b'), '~/a/b');
  assert.equal(shortPath('/Users/el/Projects/ezAI/web'), '~/…/ezAI/web');
  assert.equal(shortPath('/srv/a/b'), '/srv/a/b');
  assert.equal(shortPath('/srv/a/b/c'), '/…/b/c');
  // only a home at the start counts, and only a whole folder name
  assert.equal(shortPath('/data/Users/el'), '/data/Users/el');
  assert.equal(shortPath('/Usersx/el/a'), '/Usersx/el/a');
});

test('emptyState: one sentence and never a button of its own unless the head lacks it', () => {
  const plain = fake(emptyState('Nothing yet.', { key: 'memory' }));
  assert.equal(plain.attributes['data-empty'], 'memory');
  assert.equal(plain.textContent, 'Nothing yet.');
  assert.equal(plain.parts('page-empty-actions').length, 0);
  const withActions = fake(emptyState('Off', { actions: ['A', null, false] }));
  assert.equal(withActions.parts('page-empty-actions').length, 1);
});

test('pageShell: a title and the actions, no lead line, and the shell title row hides', () => {
  /** @type {string[]} */
  const headers = [];
  const ctx = /** @type {ViewContext} */ (/** @type {unknown} */ ({ setHeader: (/** @type {string} */ text) => headers.push(text) }));
  const page = fake(pageShell(ctx, { key: 'k', title: 'Title', actions: [null, false] }));
  assert.deepEqual(headers, ['']);
  const title = page.parts('page-title')[0];
  assert.equal(title?.childNodes.length, 1);
  assert.equal(page.parts('page-actions').length, 0);
});

test('rowSwitch: flips back and reports when the request fails', async () => {
  /** @type {unknown[]} */
  const failed = [];
  /** @type {boolean[]} */
  const sent = [];
  const input = /** @type {HTMLInputElement & { listeners: Record<string, Array<() => Promise<void>>> }} */ (
    /** @type {unknown} */ (
      rowSwitch({
        part: 'x-toggle',
        label: 'On: x',
        checked: true,
        toggle: async (on) => {
          sent.push(on);
          throw new Error('nope');
        },
        fail: (e) => failed.push(e),
      })
    )
  );
  input.checked = false;
  await input.listeners.change?.[0]?.();
  assert.deepEqual(sent, [false]);
  assert.equal(input.checked, true);
  assert.equal(failed.length, 1);
});

test('removeItem: a "no" puts the focus back on the menu button; an error is reported', async () => {
  let focused = 0;
  /** @type {unknown[]} */
  const failed = [];
  const button = /** @type {HTMLElement} */ (/** @type {unknown} */ ({ focus: () => focused++ }));
  const no = removeItem(
    'Delete',
    async () => false,
    () => button,
    (e) => failed.push(e),
  );
  assert.equal(no.danger, true);
  await no.onSelect?.();
  assert.equal(focused, 1);
  const yes = removeItem(
    'Delete',
    async () => true,
    () => button,
    (e) => failed.push(e),
  );
  await yes.onSelect?.();
  assert.equal(focused, 1);
  const broken = removeItem(
    'Delete',
    () => Promise.reject(new Error('gone')),
    () => button,
    (e) => failed.push(e),
  );
  await broken.onSelect?.();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(failed.length, 1);
});
