import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { fakeClient, fakeDesktop, fakeDom, loadTranslations } from './helpers.js';

const { el } = fakeDom();
const { createSidePane, createToolWatch, tabStep } = await import('../../web/components/session/side-pane.js');
before(() => loadTranslations('en'));

test('the side pane starts closed in the desktop app when the browser keeps localStorage shut', () => {
  // the desktop bridge is what makes the pane look up whether it was open
  window.ezaiDesktop = fakeDesktop();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    },
  });
  let toggled = 0;
  const pane = createSidePane({ client: fakeClient(), sid: 's1', layout: el('div'), onToggle: () => toggled++ });
  assert.equal(pane.isOpen(), false);
  assert.equal(toggled, 0);
  pane.dispose();
});

test('a tool call that names an open file reports that file when its result is in', () => {
  /** @type {string[]} */
  const changed = [];
  const note = createToolWatch(
    (path) => path === '/w/open.js',
    (path) => changed.push(path),
  );
  note({ type: 'tool_use', toolUseId: 'a', name: 'Edit', input: { file_path: '/w/open.js', old_string: 'x', new_string: 'y' } });
  note({ type: 'tool_use', toolUseId: 'b', name: 'Write', input: { file_path: '/w/other.js', content: '' } });
  note({ type: 'tool_use', toolUseId: 'c', name: 'Bash', input: { command: 'ls' } });
  note({ type: 'tool_use', toolUseId: 'd', name: 'Odd', input: 'no object' });
  assert.deepEqual(changed, [], 'not before the tool is done');
  note({ type: 'tool_result', toolUseId: 'b', content: 'ok' });
  note({ type: 'tool_result', toolUseId: 'c', content: 'ok' });
  note({ type: 'tool_result', toolUseId: 'd', content: 'ok' });
  assert.deepEqual(changed, []);
  note({ type: 'tool_result', toolUseId: 'a', content: 'ok' });
  note({ type: 'tool_result', toolUseId: 'a', content: 'ok' });
  assert.deepEqual(changed, ['/w/open.js'], 'once per call');
});

test('the arrow keys go round the tabs, Home and End to the ends; other keys and a focus elsewhere move nothing', () => {
  assert.equal(tabStep('ArrowRight', 0, 3), 1);
  assert.equal(tabStep('ArrowRight', 2, 3), 0);
  assert.equal(tabStep('ArrowLeft', 0, 3), 2);
  assert.equal(tabStep('ArrowLeft', 2, 3), 1);
  assert.equal(tabStep('Home', 2, 3), 0);
  assert.equal(tabStep('End', 0, 3), 2);
  assert.equal(tabStep('Enter', 1, 3), -1);
  assert.equal(tabStep('ArrowRight', -1, 3), -1, 'the key came from the close button of a tab');
});
