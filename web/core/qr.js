// QR codes (byte mode, error correction level M) drawn as SVG. A small port of the QR Code generator library by
// Project Nayuki (https://www.nayuki.io/page/qr-code-generator-library), MIT License:
//
// Copyright (c) Project Nayuki. (MIT License)
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
// documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
// rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
// persons to whom the Software is furnished to do so, subject to the following conditions:
// - The above copyright notice and this permission notice shall be included in all copies or substantial portions of
//   the Software.
// - The Software is provided "as is", without warranty of any kind, express or implied, including but not limited to
//   the warranties of merchantability, fitness for a particular purpose and noninfringement. In no event shall the
//   authors or copyright holders be liable for any claim, damages or other liability, whether in an action of
//   contract, tort or otherwise, arising from, out of or in connection with the Software or the use or other dealings
//   in the Software.

// level M, indexed by version (1..40)
const ECC_PER_BLOCK = [
  -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  28, 28, 28, 28, 28, 28, 28,
];
const BLOCKS = [
  -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43,
  45, 47, 49,
];
/** The two format bits of level M. */
const ECL_BITS = 0;

/** @param {number} ver */
function rawModules(ver) {
  let n = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const align = Math.floor(ver / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (ver >= 7) n -= 36;
  }
  return n;
}
/** @param {number} ver */
const dataCodewords = (ver) => Math.floor(rawModules(ver) / 8) - eccPerBlock(ver) * blockCount(ver);
/** @param {number} ver */
const eccPerBlock = (ver) => ECC_PER_BLOCK[ver] ?? 0;
/** @param {number} ver */
const blockCount = (ver) => BLOCKS[ver] ?? 1;

/** @param {number} x @param {number} y */
function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}
/** @param {number} degree */
function rsDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMul(result[j] ?? 0, root);
      if (j + 1 < result.length) result[j] ^= result[j + 1] ?? 0;
    }
    root = gfMul(root, 0x02);
  }
  return result;
}
/** @param {number[]} data @param {number[]} divisor */
function rsRemainder(data, divisor) {
  let result = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ (result[0] ?? 0);
    const shifted = [...result.slice(1), 0];
    result = shifted.map((r, i) => r ^ gfMul(divisor[i] ?? 0, factor));
  }
  return result;
}

/** @param {number} x @param {number} i */
const bit = (x, i) => ((x >>> i) & 1) !== 0;

/**
 * The modules of the QR code for `text`, row by row (true is dark), without the quiet zone.
 * @param {string} text
 * @returns {boolean[][]}
 */
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(text)];
  let ver = 1;
  for (; ; ver++) {
    if (ver > 40) throw new Error('too long for a QR code');
    if (4 + (ver <= 9 ? 8 : 16) + bytes.length * 8 <= dataCodewords(ver) * 8) break;
  }
  const capacity = dataCodewords(ver) * 8;
  /** @type {number[]} */
  const bits = [];
  /** @param {number} val @param {number} len */
  const put = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  /** @type {number[]} */
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));

  // error correction, per block, then the blocks interleaved
  const numBlocks = blockCount(ver);
  const eccLen = eccPerBlock(ver);
  const raw = Math.floor(rawModules(ver) / 8);
  const numShort = numBlocks - (raw % numBlocks);
  const shortLen = Math.floor(raw / numBlocks);
  const divisor = rsDivisor(eccLen);
  /** @type {number[][]} */
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, divisor);
    if (i < numShort) dat.push(0);
    blocks.push([...dat, ...ecc]);
  }
  /** @type {number[]} */
  const codewords = [];
  for (let i = 0; i < shortLen + 1; i++)
    blocks.forEach((block, j) => {
      if (i !== shortLen - eccLen || j >= numShort) codewords.push(block[i] ?? 0);
    });

  const size = ver * 4 + 17;
  const modules = new Uint8Array(size * size);
  const fixed = new Uint8Array(size * size);
  /** @param {number} x @param {number} y */
  const dark = (x, y) => modules[y * size + x] === 1;
  /** @param {number} x @param {number} y */
  const isFixed = (x, y) => fixed[y * size + x] === 1;
  /** @param {number} x @param {number} y @param {boolean} on */
  const setModule = (x, y, on) => {
    modules[y * size + x] = on ? 1 : 0;
  };
  /** @param {number} x @param {number} y @param {boolean} on */
  const setFixed = (x, y, on) => {
    setModule(x, y, on);
    fixed[y * size + x] = 1;
  };
  for (let i = 0; i < size; i++) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of /** @type {[number, number][]} */ ([
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ]))
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) setFixed(x, y, d !== 2 && d !== 4);
      }
  if (ver > 1) {
    const n = Math.floor(ver / 7) + 2;
    const step = Math.floor((ver * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
    const pos = [6];
    for (let p = size - 7; pos.length < n; p -= step) pos.splice(1, 0, p);
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
        for (let dy = -2; dy <= 2; dy++)
          for (let dx = -2; dx <= 2; dx++) setFixed((pos[i] ?? 0) + dx, (pos[j] ?? 0) + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
  }
  /** @param {number} mask */
  const drawFormat = (mask) => {
    const d = (ECL_BITS << 3) | mask;
    let rem = d;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const f = ((d << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) setFixed(8, i, bit(f, i));
    setFixed(8, 7, bit(f, 6));
    setFixed(8, 8, bit(f, 7));
    setFixed(7, 8, bit(f, 8));
    for (let i = 9; i < 15; i++) setFixed(14 - i, 8, bit(f, i));
    for (let i = 0; i < 8; i++) setFixed(size - 1 - i, 8, bit(f, i));
    for (let i = 8; i < 15; i++) setFixed(8, size - 15 + i, bit(f, i));
    setFixed(8, size - 8, true);
  };
  drawFormat(0);
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const v = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFixed(a, b, bit(v, i));
      setFixed(b, a, bit(v, i));
    }
  }
  // the data, in two-module columns zigzagging up and down from the bottom right
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++)
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (!isFixed(x, y) && i < codewords.length * 8) {
          setModule(x, y, bit(codewords[i >>> 3] ?? 0, 7 - (i & 7)));
          i++;
        }
      }
  }

  /** @param {number} mask */
  const applyMask = (mask) => {
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const flip = [
          (x + y) % 2 === 0,
          y % 2 === 0,
          x % 3 === 0,
          (x + y) % 3 === 0,
          (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
          ((x * y) % 2) + ((x * y) % 3) === 0,
          (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
          (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
        ][mask];
        if (!isFixed(x, y) && flip) setModule(x, y, !dark(x, y));
      }
  };
  const penalty = () => {
    let score = 0;
    let darkCount = 0;
    const lines = [];
    for (let a = 0; a < size; a++) {
      let row = '';
      let col = '';
      for (let b = 0; b < size; b++) {
        row += dark(b, a) ? '1' : '0';
        col += dark(a, b) ? '1' : '0';
      }
      lines.push(row, col);
    }
    for (const line of lines) {
      for (const [run] of line.matchAll(/0{5,}|1{5,}/g)) score += run.length - 2;
      score += 40 * (line.match(/(?=(00001011101|10111010000))/g)?.length ?? 0);
    }
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const c = dark(x, y);
        if (c) darkCount++;
        if (x < size - 1 && y < size - 1 && c === dark(x + 1, y) && c === dark(x, y + 1) && c === dark(x + 1, y + 1)) score += 3;
      }
    const total = size * size;
    return score + (Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1) * 10;
  };
  let best = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    drawFormat(mask);
    const score = penalty();
    if (score < bestScore) {
      best = mask;
      bestScore = score;
    }
    applyMask(mask);
  }
  applyMask(best);
  drawFormat(best);
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => dark(x, y)));
}

const SVG = 'http://www.w3.org/2000/svg';
const QUIET = 4;

/**
 * The QR code for `text` as an SVG with its quiet zone; the colours come from the stylesheet.
 * @param {string} text
 * @param {string} label
 */
export function qrSvg(text, label) {
  const modules = qrMatrix(text);
  const size = modules.length + QUIET * 2;
  let d = '';
  modules.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) d += `M${x + QUIET} ${y + QUIET}h1v1h-1z`;
    });
  });
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const paper = document.createElementNS(SVG, 'rect');
  paper.setAttribute('width', String(size));
  paper.setAttribute('height', String(size));
  paper.setAttribute('data-qr', 'paper');
  const ink = document.createElementNS(SVG, 'path');
  ink.setAttribute('d', d);
  ink.setAttribute('data-qr', 'ink');
  svg.append(paper, ink);
  return svg;
}
