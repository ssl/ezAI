import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeDom } from './helpers.js';

fakeDom();
const { nearTop, PAGE, windowParams } = await import('../../web/components/session/older-pages.js');

test('the first load asks for the newest page; a reload after a reconnect for everything from the oldest message shown; images by reference', () => {
  assert.deepEqual(windowParams('s1', null), { id: 's1', limit: PAGE, imageRefs: true });
  assert.deepEqual(windowParams('s1', 'm7'), { id: 's1', from: 'm7', imageRefs: true });
});

test('the next page is fetched within a screen of the top, at least 400 pixels', () => {
  assert.equal(nearTop({ scrollTop: 700, scrollHeight: 9000, clientHeight: 800 }), true);
  assert.equal(nearTop({ scrollTop: 900, scrollHeight: 9000, clientHeight: 800 }), false);
  assert.equal(nearTop({ scrollTop: 350, scrollHeight: 9000, clientHeight: 200 }), true);
  assert.equal(nearTop({ scrollTop: 450, scrollHeight: 9000, clientHeight: 200 }), false);
});
