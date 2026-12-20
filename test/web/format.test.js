// Numbers, dates and durations follow the language of the page, not the language of the browser.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { loadTranslations } from './helpers.js';

const { elapsed, fmtBytes, fmtDateTime, fmtDownload, fmtMemory, fmtNumber, fmtRelative, fmtTokens } = await import(
  '../../web/core/format.js'
);
const { absReset } = await import('../../web/core/limits.js');

const AT = '2026-12-08T10:00:00Z';

test('dates in Dutch and in English, whatever the browser says', async () => {
  await loadTranslations('nl');
  assert.equal(fmtDateTime(AT, { month: 'long', timeZone: 'UTC' }), 'december');
  assert.match(absReset(AT), /^8 dec 2026/);
  assert.equal(fmtRelative(Date.parse(AT) + 3 * 3_600_000, Date.parse(AT)), 'over 3 uur');
  await loadTranslations('en');
  assert.equal(fmtDateTime(AT, { month: 'long', timeZone: 'UTC' }), 'December');
  assert.match(absReset(AT), /^Dec 8, 2026/);
  assert.equal(absReset(null), '');
});

test('fmtRelative words anything under 48 hours in hours and never names a calendar day', async () => {
  const mon22 = new Date(2026, 11, 7, 22).getTime();
  const wed04 = new Date(2026, 11, 9, 4).getTime();
  const mon23 = new Date(2026, 11, 7, 23).getTime();
  const thu00 = new Date(2026, 11, 10, 0).getTime();
  await loadTranslations('en');
  assert.equal(fmtRelative(wed04, mon22), 'in 30 hours');
  assert.equal(fmtRelative(mon22, wed04), '30 hours ago');
  assert.equal(fmtRelative(thu00, mon23), 'in 2 days');
  await loadTranslations('nl');
  assert.equal(fmtRelative(wed04, mon22), 'over 30 uur');
  assert.equal(fmtRelative(thu00, mon23), 'over 2 dagen');
});

test('numbers and byte counts use the separators of the page language', async () => {
  await loadTranslations('nl');
  assert.equal(fmtNumber(1234.5), '1.234,5');
  assert.equal(fmtBytes(1536), '1,5 KB');
  await loadTranslations('en');
  assert.equal(fmtNumber(1234.5), '1,234.5');
  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(512), '512 B');
  assert.equal(fmtBytes(1024), '1.0 KB');
  assert.equal(fmtBytes(150 * 1024 ** 2), '150 MB');
  assert.equal(fmtBytes(1.25 * 1024 ** 3), '1.3 GB');
});

test('fmtBytes rounds before it picks the unit', async () => {
  await loadTranslations('en');
  assert.equal(fmtBytes(1048575), '1.0 MB');
  assert.equal(fmtBytes(99.96 * 1024), '100 KB');
  assert.equal(fmtBytes(1023), '1,023 B');
});

test('the store: downloads in 1000-based units as ollama.com writes them, memory in whole GB, context in K and M', async () => {
  await loadTranslations('en');
  assert.equal(fmtDownload(6583656264), '6.6 GB');
  assert.equal(fmtDownload(6583656264, 9.5e9), '6.6–9.5 GB');
  assert.equal(fmtDownload(274302030), '274 MB');
  assert.equal(fmtDownload(639150592, 1.3e9), '0.6–1.3 GB');
  assert.equal(fmtDownload(155e9), '155 GB');
  assert.equal(fmtMemory(128 * 1024 ** 3), '128 GB');
  assert.equal(fmtMemory(Math.floor((16 * 1024 ** 3 * 2) / 3)), '11 GB');
  assert.equal(fmtTokens(131072), '128K');
  assert.equal(fmtTokens(1048576), '1M');
  await loadTranslations('nl');
  assert.equal(fmtDownload(6583656264, 9.5e9), '6,6–9,5 GB');
});

test('one elapsed format: seconds, then minutes and seconds', async () => {
  await loadTranslations('en');
  assert.equal(elapsed(0), '0s');
  assert.equal(elapsed(65), '1m 5s');
});

test('no module outside core/format.js formats with the locale of the browser or its own byte units', async () => {
  const root = new URL('../../web/', import.meta.url);
  const files = (await readdir(root, { recursive: true })).filter((f) => f.endsWith('.js') && !f.startsWith('vendor'));
  const offenders = [];
  for (const f of files) {
    if (f === 'core/format.js') continue;
    const src = await readFile(new URL(f, root), 'utf8');
    if (/\.toLocale\w*String\(|\bIntl\.|\b1024\b|' [KMGT]B\b/.test(src)) offenders.push(f);
  }
  assert.deepEqual(offenders, []);
});
