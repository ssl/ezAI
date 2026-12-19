// The QR encoder of Settings › Phone access. The two fixed matrices were read back by Apple's CoreImage QR detector when
// they were recorded; the structural checks hold for every input.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { qrMatrix } from '../../web/core/qr.js';

/** @param {boolean[][]} m */
const hash = (m) =>
  createHash('sha256')
    .update(m.map((r) => r.map((b) => (b ? 1 : 0)).join('')).join('\n'))
    .digest('hex');

test('the sign-in link and a long text give the matrices that were checked against a decoder', () => {
  const link = qrMatrix(`https://ezai-mac.tail1234.ts.net/#token=${'A'.repeat(43)}`);
  assert.equal(link.length, 37);
  assert.equal(hash(link), 'd60c189d30e6e67454116c057368304eca50a79ab5cd580add5ba71d20f4b83e');
  const long = qrMatrix('x'.repeat(300));
  assert.equal(long.length, 69);
  assert.equal(hash(long), 'a6c4c99a50e77d18b6ddfdcbd85fffbd3b4da81e4eabc96b030a3f559d2b7fbb');
});

test('every code has its finder patterns, timing lines and a valid level M format', () => {
  for (const text of ['hi', 'https://a.b/#token=xyz', 'é'.repeat(40), 'y'.repeat(1200)]) {
    const m = qrMatrix(text);
    const size = m.length;
    assert.equal((size - 17) % 4, 0);
    const at = (/** @type {number} */ x, /** @type {number} */ y) => m[y]?.[x] === true;
    for (const [ox, oy] of [
      [0, 0],
      [size - 7, 0],
      [0, size - 7],
    ])
      for (let y = 0; y < 7; y++)
        for (let x = 0; x < 7; x++) {
          const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
          assert.equal(at((ox ?? 0) + x, (oy ?? 0) + y), d !== 2, `${text.slice(0, 8)} finder at ${ox},${oy}`);
        }
    for (let i = 8; i < size - 8; i++) {
      assert.equal(at(i, 6), i % 2 === 0);
      assert.equal(at(6, i), i % 2 === 0);
    }
    // the format bits beside the top left finder: level M (00) and a mask, protected by their BCH code
    let f = 0;
    for (let i = 0; i <= 5; i++) f |= (at(8, i) ? 1 : 0) << i;
    f |= (at(8, 7) ? 1 : 0) << 6;
    f |= (at(8, 8) ? 1 : 0) << 7;
    f |= (at(7, 8) ? 1 : 0) << 8;
    for (let i = 9; i < 15; i++) f |= (at(14 - i, 8) ? 1 : 0) << i;
    const data = (f ^ 0x5412) >>> 10;
    assert.equal(data >>> 3, 0, 'level M');
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    assert.equal(((data << 10) | rem) ^ 0x5412, f);
    assert.ok(at(8, size - 8), 'the dark module');
  }
  assert.throws(() => qrMatrix('z'.repeat(3000)), /too long/);
});
