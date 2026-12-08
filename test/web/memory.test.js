import assert from 'node:assert/strict';
import test from 'node:test';
import { blocksFor, moveId, scopeIds } from '../../web/core/memory.js';

/**
 * @param {string} id
 * @param {Partial<MemoryBlock>} [o]
 * @returns {MemoryBlock}
 */
const block = (id, o = {}) => ({
  id,
  title: id,
  text: 'x',
  enabled: true,
  scope: 'all',
  order: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...o,
});

test('blocksFor: enabled blocks for all accounts or naming this one, in order', () => {
  const list = [block('all'), block('off', { enabled: false }), block('mine', { scope: ['a'] }), block('theirs', { scope: ['b'] })];
  assert.deepEqual(
    blocksFor(list, 'a').map((b) => b.id),
    ['all', 'mine'],
  );
  assert.deepEqual(
    blocksFor(list, 'c').map((b) => b.id),
    ['all'],
  );
  assert.deepEqual(blocksFor(null, 'a'), []);
});

test('moveId: one place up or down, not past either end', () => {
  assert.deepEqual(moveId(['a', 'b', 'c'], 'c', -1), ['a', 'c', 'b']);
  assert.deepEqual(moveId(['a', 'b', 'c'], 'a', 1), ['b', 'a', 'c']);
  assert.equal(moveId(['a', 'b'], 'a', -1), null);
  assert.equal(moveId(['a', 'b'], 'b', 1), null);
  assert.equal(moveId(['a', 'b'], 'z', 1), null);
});

test('scopeIds: all stays all, a list keeps the accounts that exist in account order', () => {
  const profiles = [{ id: 'b' }, { id: 'a' }];
  assert.equal(scopeIds('all', profiles), 'all');
  assert.deepEqual(scopeIds(['a', 'gone', 'b'], profiles), ['b', 'a']);
});
