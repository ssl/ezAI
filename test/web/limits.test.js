import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { headroom, roomiest, usable } from '../../web/core/accounts-data.js';
import { headlineWindow, pct, relReset, shownWindows, windowLabel } from '../../web/core/limits.js';
import { limitWindow, loadTranslations, profile } from './helpers.js';

before(() => loadTranslations('nl'));

const NOW = Date.parse('2026-12-07T12:00:00Z');
/** @param {number} n */
const inMinutes = (n) => new Date(NOW + n * 60_000).toISOString();

test('pct rounds a share to whole percents and shows a dash for "not measured"', () => {
  assert.equal(pct(0.126), '13%');
  assert.equal(pct(0), '0%');
  assert.equal(pct(null), '–');
});

test('relReset words the time like fmtRelative, and says "now" once the moment has passed', () => {
  assert.equal(relReset(inMinutes(12), NOW), 'reset over 12 minuten');
  assert.equal(relReset(inMinutes(180), NOW), 'reset over 3 uur');
  assert.equal(relReset(inMinutes(3 * 1440), NOW), 'reset over 3 dagen');
  assert.equal(relReset(inMinutes(-5), NOW), 'reset nu');
  assert.equal(relReset(null, NOW), 'reset onbekend');
});

test('headlineWindow prefers the five-hour window, otherwise the fullest one', () => {
  const week = limitWindow({ key: 'seven_day', utilization: 0.9 }),
    opus = limitWindow({ key: 'seven_day_opus', utilization: 0.2 });
  assert.equal(headlineWindow([week, limitWindow({ key: 'five_hour', utilization: 0.1 })])?.key, 'five_hour');
  assert.equal(headlineWindow([opus, week]), week);
  assert.equal(headlineWindow([]), null);
});

test('windowLabel translates known windows and leaves unknown keys readable', () => {
  assert.equal(windowLabel('five_hour'), '5 uur');
  assert.equal(windowLabel('brand_new_window'), 'brand_new_window');
});

test('usable: local models always, an account only when signed in', () => {
  assert.equal(usable(profile({ type: 'ollama', hasSecret: false })), true);
  assert.equal(usable(profile({ type: 'claude', hasSecret: true })), true);
  assert.ok(!usable(profile({ type: 'claude', hasSecret: false })));
});

test('headroom is what the fullest window leaves; a window past its reset counts as empty', () => {
  assert.equal(headroom([limitWindow({ utilization: 0.25 }), limitWindow({ utilization: 0.75 })], NOW), 0.25);
  assert.equal(headroom([limitWindow({ utilization: 1.2 })], NOW), 0);
  assert.equal(headroom([limitWindow({ utilization: 0.9, resetsAt: inMinutes(-1) })], NOW), 1);
  assert.equal(headroom([limitWindow({ utilization: null })], NOW), null);
  assert.equal(headroom(undefined, NOW), null);
});

test('roomiest: the signed-in account with the most room, only when there is something to compare', () => {
  const profiles = [
    profile({ id: 'a', type: 'claude', hasSecret: true }),
    profile({ id: 'b', type: 'claude', hasSecret: true }),
    profile({ id: 'c', type: 'claude', hasSecret: false }),
    profile({ id: 'd', type: 'claude', hasSecret: true }),
  ];
  const limits = new Map([
    ['a', [limitWindow({ utilization: 0.8 })]],
    ['b', [limitWindow({ utilization: 0.3 })]],
    ['c', [limitWindow({ utilization: 0 })]],
  ]);
  assert.equal(roomiest(profiles, limits)?.id, 'b'); // c has the most room but is signed out; d is not measured
  assert.equal(roomiest(profiles, limits, 'b')?.id, 'a'); // "anything but the current one": one candidate is enough
  assert.equal(roomiest(profiles, new Map([['a', [limitWindow({ utilization: 0.8 })]]])), null);
});

test('shownWindows drops the windows that repeat another one with overage counted in', () => {
  const windows = [
    limitWindow({ key: 'five_hour', utilization: 0.2 }),
    limitWindow({ key: 'seven_day', utilization: 0.5 }),
    limitWindow({ key: 'seven_day_overage_included', utilization: 0.6 }),
  ];
  assert.deepEqual(
    shownWindows(windows).map((w) => w.key),
    ['five_hour', 'seven_day'],
  );
  assert.deepEqual(shownWindows(null), []);
});
