import assert from 'node:assert/strict';
import test from 'node:test';
import { fake, fakeDom } from './helpers.js';

const { el } = fakeDom();
const { field } = await import('../../web/core/sheet.js');

test('a hint is tied to its control, with an id of its own', () => {
  const name = fake(el('input'));
  const text = fake(el('textarea'));
  const first = fake(field('Name', /** @type {HTMLElement} */ (/** @type {unknown} */ (name)), { hint: 'Lower-case letters' }));
  const second = fake(field('Text', /** @type {HTMLElement} */ (/** @type {unknown} */ (text)), { hint: 'One per line' }));
  const [hint1] = first.parts('field-hint');
  const [hint2] = second.parts('field-hint');
  assert.ok(hint1?.attributes.id);
  assert.equal(name.attributes['aria-describedby'], hint1?.attributes.id);
  assert.equal(text.attributes['aria-describedby'], hint2?.attributes.id);
  assert.notEqual(hint1?.attributes.id, hint2?.attributes.id);
});

test('in a box with buttons, the label and the hint go to the input', () => {
  const path = fake(el('input'));
  Object.assign(path, { id: 'skill-path' });
  const box = el('div');
  box.append(/** @type {Node} */ (/** @type {unknown} */ (path)), el('button'));
  const node = fake(field('Folder', box, { hint: 'A folder' }));
  assert.equal(node.querySelectorAll('label')[0]?.attributes.for, 'skill-path');
  assert.equal(path.attributes['aria-describedby'], node.parts('field-hint')[0]?.attributes.id);
  assert.equal(fake(box).attributes['aria-describedby'], undefined);
});

test('a field without a hint describes nothing', () => {
  const input = fake(el('input'));
  field('Name', /** @type {HTMLElement} */ (/** @type {unknown} */ (input)));
  assert.equal(input.attributes['aria-describedby'], undefined);
});
