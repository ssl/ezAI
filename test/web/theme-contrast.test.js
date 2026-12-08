// The built-in themes keep WCAG contrast: 4.5:1 for text, 3:1 for the edges of controls and the focus outline.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

/** @typedef {[number, number, number]} Rgb */
/** @typedef {{ rgb: Rgb, alpha: number }} Colour */

/**
 * @param {string} name
 * @returns {Record<string, string>}
 */
const tokensOf = (name) => JSON.parse(readFileSync(new URL(`../../web/themes/${name}.json`, import.meta.url), 'utf8')).tokens;
const dark = tokensOf('default-dark');
const THEMES = { 'default-dark': dark, 'default-light': { ...dark, ...tokensOf('default-light') } };

/** @param {number} v */
const encode = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
/** @param {number} v */
const decode = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/**
 * `oklch(L% C H / A)` as sRGB, clipped to the gamut the way a screen shows it.
 * @param {string} value
 * @returns {Colour}
 */
function colour(value) {
  const m = /^oklch\(([\d.]+)%\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/.exec(value);
  assert.ok(m, `${value} is no oklch() colour`);
  const [l, c, h] = [Number(m[1]) / 100, Number(m[2]), (Number(m[3]) * Math.PI) / 180];
  const [a, b] = [c * Math.cos(h), c * Math.sin(h)];
  const [L, M, S] = [
    (l + 0.3963377774 * a + 0.2158037573 * b) ** 3,
    (l - 0.1055613458 * a - 0.0638541728 * b) ** 3,
    (l - 0.0894841775 * a - 1.291485548 * b) ** 3,
  ];
  const linear = [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ];
  const [r = 0, g = 0, bl = 0] = linear.map((v) => encode(Math.min(1, Math.max(0, v))));
  return { rgb: [r, g, bl], alpha: m[4] === undefined ? 1 : Number(m[4]) };
}
/**
 * What `top` looks like on the opaque `under`.
 * @param {Colour} top
 * @param {Rgb} under
 * @returns {Rgb}
 */
const over = (top, under) => [
  top.rgb[0] * top.alpha + under[0] * (1 - top.alpha),
  top.rgb[1] * top.alpha + under[1] * (1 - top.alpha),
  top.rgb[2] * top.alpha + under[2] * (1 - top.alpha),
];
/** @param {Rgb} rgb */
const luminance = (rgb) => 0.2126 * decode(rgb[0]) + 0.7152 * decode(rgb[1]) + 0.0722 * decode(rgb[2]);
/**
 * @param {Rgb} x
 * @param {Rgb} y
 */
const contrast = (x, y) => (Math.max(luminance(x), luminance(y)) + 0.05) / (Math.min(luminance(x), luminance(y)) + 0.05);

const SURFACES = ['bg', 'surface', 'well'];
const TEXT = ['text', 'text-muted', 'text-faint', 'accent', 'danger', 'warning', 'success'];
// what draws the edge of a control or marks the focus: a part of the interface a user has to be able to see
const EDGES = ['field-border', 'focus'];

for (const [name, tokens] of Object.entries(THEMES)) {
  /** @param {string} token */
  const get = (token) => colour(tokens[token] ?? '');
  /**
   * The surfaces a colour is drawn on: each solid one, and the quiet fill of a field on each.
   * @returns {[string, Rgb][]}
   */
  const grounds = () =>
    SURFACES.flatMap((s) => {
      const solid = get(s).rgb;
      return /** @type {[string, Rgb][]} */ ([
        [s, solid],
        [`surface-2 on ${s}`, over(get('surface-2'), solid)],
      ]);
    });

  test(`${name}: text colours keep 4.5:1 on every surface`, () => {
    for (const token of TEXT)
      for (const s of SURFACES) {
        const ground = get(s).rgb;
        const ratio = contrast(over(get(token), ground), ground);
        assert.ok(ratio >= 4.5, `${token} on ${s} is ${ratio.toFixed(2)}:1`);
      }
  });

  test(`${name}: the text on the filled action keeps 4.5:1 in every state`, () => {
    for (const fill of ['accent-solid', 'accent-hover', 'accent-pressed']) {
      const ratio = contrast(get('accent-fg').rgb, get(fill).rgb);
      assert.ok(ratio >= 4.5, `accent-fg on ${fill} is ${ratio.toFixed(2)}:1`);
    }
  });

  test(`${name}: the edge of a field and the focus outline keep 3:1 on every surface`, () => {
    for (const token of EDGES)
      for (const [label, ground] of grounds()) {
        const ratio = contrast(over(get(token), ground), ground);
        assert.ok(ratio >= 3, `${token} on ${label} is ${ratio.toFixed(2)}:1`);
      }
  });
}

test('the tokens for hairlines are not used for the edge of a control', () => {
  // `border` and `border-strong` are below 3:1 by design, so a field, a switch or a chosen option must not rely on them
  const dir = new URL('../../web/styles/', import.meta.url);
  const css = readdirSync(dir)
    .filter((file) => file.endsWith('.css'))
    .map((file) => readFileSync(new URL(file, dir), 'utf8'))
    .join('\n');
  const rules = css.match(/[^{}]+\{[^{}]*\}/g) ?? [];
  const controls = /\.ez-input|\.ez-select|\.ez-textarea|\.ez-switch|\[aria-pressed="true"\]|\[aria-selected="true"\]|input\[type/;
  const weak = rules.filter((rule) => controls.test(rule.split('{')[0] ?? '') && /var\(--ez-border(-strong)?\)/.test(rule));
  assert.deepEqual(
    weak.map((rule) => rule.split('{')[0]?.trim()),
    [],
  );
});
