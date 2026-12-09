// Geometry comes from tokens too: corner radii, stacking order and font sizes are set once, in the :root of base.css.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const dir = new URL('../../web/styles/', import.meta.url);
const sheets = readdirSync(dir)
  .filter((f) => f.endsWith('.css'))
  .map((f) => ({ f, css: readFileSync(new URL(f, dir), 'utf8') }));

/**
 * The declarations outside the :root blocks, with their line numbers.
 * @param {string} css
 */
function declarations(css) {
  /** @type {{ line: number, prop: string, value: string }[]} */
  const out = [];
  let inRoot = false;
  css.split('\n').forEach((text, i) => {
    if (/^\s*:root\b[^{]*\{/.test(text)) inRoot = true;
    else if (inRoot && /^\s*}/.test(text)) inRoot = false;
    const m = /^\s*([a-z-]+)\s*:\s*([^;]+);/.exec(text);
    if (m && !inRoot) out.push({ line: i + 1, prop: m[1] ?? '', value: (m[2] ?? '').trim() });
  });
  return out;
}

test('radii, z-indices and font sizes outside :root use tokens', () => {
  /** @type {string[]} */
  const raw = [];
  for (const { f, css } of sheets)
    for (const { line, prop, value } of declarations(css)) {
      const bad =
        (/radius$/.test(prop) && !/^(0|50%|inherit)$/.test(value) && /\d(px|rem)/.test(value.replace(/var\([^)]*\)/g, ''))) ||
        (prop === 'z-index' && /^-?\d+$/.test(value)) ||
        (prop === 'font-size' && /\d(px|rem)/.test(value.replace(/var\([^)]*\)/g, '')));
      if (bad) raw.push(`${f}:${line} ${prop}: ${value}`);
    }
  assert.deepEqual(raw, []);
});

test('every --ez-* token a stylesheet reads is defined', () => {
  const all = sheets.map((s) => s.css).join('\n');
  const defined = new Set([...all.matchAll(/(--ez-[\w-]+)\s*:/g)].map((m) => m[1]));
  for (const name of ['default-dark', 'default-light']) {
    const theme = JSON.parse(readFileSync(new URL(`../../web/themes/${name}.json`, import.meta.url), 'utf8'));
    for (const k of Object.keys(theme.tokens)) defined.add(`--ez-${k}`);
  }
  const missing = [...new Set([...all.matchAll(/var\((--ez-[\w-]+)/g)].map((m) => m[1]))].filter((n) => !defined.has(n));
  assert.deepEqual(missing, []);
});

test('the smaller and larger radii follow the theme radius', () => {
  const base = sheets.find((s) => s.f === 'base.css')?.css ?? '';
  const scale = [...base.matchAll(/(--ez-radius-(?:hair|xs|sm|xl|2xl|3xl))\s*:\s*([^;]+);/g)];
  assert.equal(scale.length, 6);
  for (const [, name, value] of scale) assert.match(value ?? '', /^calc\(var\(--ez-radius\) \* [\d.]+\)$/, `${name}`);
});
