import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeDom } from './helpers.js';

fakeDom();
const { splitToken } = await import('../../web/core/store.js');

test('splitToken: the token comes out of the hash and the page it names stays', () => {
  assert.deepEqual(splitToken('#token=abc'), { token: 'abc', pair: null, hash: '#/' });
  assert.deepEqual(splitToken('#/s/one?token=abc'), { token: 'abc', pair: null, hash: '#/s/one' });
  assert.deepEqual(splitToken('#/files?path=%2Ftmp%2Fa.txt&token=a%2Bb'), {
    token: 'a+b',
    pair: null,
    hash: '#/files?path=%2Ftmp%2Fa.txt',
  });
  assert.deepEqual(splitToken('#/settings'), { token: null, pair: null, hash: '#/settings' });
  assert.deepEqual(splitToken(''), { token: null, pair: null, hash: '#/' });
});

test('splitToken: the pairing code of a sign-in code comes out of the hash as well', () => {
  assert.deepEqual(splitToken('#pair=c0de-_x'), { token: null, pair: 'c0de-_x', hash: '#/' });
  assert.deepEqual(splitToken('#/settings?pair=c0de'), { token: null, pair: 'c0de', hash: '#/settings' });
});
