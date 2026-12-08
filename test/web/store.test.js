import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeDom } from './helpers.js';

fakeDom();
const { splitToken } = await import('../../web/core/store.js');

test('splitToken: the token comes out of the hash and the page it names stays', () => {
  assert.deepEqual(splitToken('#token=abc'), { token: 'abc', hash: '#/' });
  assert.deepEqual(splitToken('#/s/one?token=abc'), { token: 'abc', hash: '#/s/one' });
  assert.deepEqual(splitToken('#/files?path=%2Ftmp%2Fa.txt&token=a%2Bb'), { token: 'a+b', hash: '#/files?path=%2Ftmp%2Fa.txt' });
  assert.deepEqual(splitToken('#/settings'), { token: null, hash: '#/settings' });
  assert.deepEqual(splitToken(''), { token: null, hash: '#/' });
});
