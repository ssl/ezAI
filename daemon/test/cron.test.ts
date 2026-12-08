import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextRun, parse, validate } from '../src/lib/cron.ts';

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0);
const eq = (a: Date | null, b: Date) => assert.equal(a?.getTime(), b.getTime(), `${a} != ${b}`);

test('validate accepts well-formed expressions and rejects the rest', () => {
  for (const ok of [
    '* * * * *',
    '*/5 * * * *',
    '0 8 * * 1-5',
    '0 9 1,15 jan-mar *',
    '10-30/5 * * * *',
    '0 0 * * 7',
    '0 0 * * sun',
    '5/15 * * * *',
  ])
    assert.equal(validate(ok), null, ok);
  for (const bad of [
    '',
    '* * * *',
    '* * * * * *',
    '60 * * * *',
    '* 24 * * *',
    '* * 0 * *',
    '* * * 13 *',
    '* * * * 8',
    '5-1 * * * *',
    '*/0 * * * *',
    'a * * * *',
    '1,,2 * * * *',
    '1/2/3 * * * *',
  ])
    assert.notEqual(validate(bad), null, bad);
});

test('every minute and a minute step give the next run', () => {
  eq(nextRun('* * * * *', at(2026, 1, 1, 10, 0)), at(2026, 1, 1, 10, 1));
  eq(nextRun('*/15 * * * *', at(2026, 1, 1, 10, 14)), at(2026, 1, 1, 10, 15));
  eq(nextRun('*/15 * * * *', at(2026, 1, 1, 10, 45)), at(2026, 1, 1, 11, 0));
  // seconds are ignored, result strictly after
  eq(nextRun('0 * * * *', new Date(2026, 0, 1, 10, 0, 30)), at(2026, 1, 1, 11, 0));
});

test('step ranges and lists give the next run', () => {
  assert.deepEqual([...parse('10-30/10 * * * *').minutes], [10, 20, 30]);
  assert.deepEqual([...parse('5/20 * * * *').minutes], [5, 25, 45]);
  assert.deepEqual([...parse('1,3,5 * * * *').minutes], [1, 3, 5]);
  eq(nextRun('10-30/10 * * * *', at(2026, 1, 1, 10, 30)), at(2026, 1, 1, 11, 10));
});

test('day of week takes 0 and 7 as sunday, and names and ranges', () => {
  // 2026-01-04 is a Sunday
  eq(nextRun('0 8 * * 0', at(2026, 1, 1)), at(2026, 1, 4, 8));
  eq(nextRun('0 8 * * 7', at(2026, 1, 1)), at(2026, 1, 4, 8));
  eq(nextRun('0 8 * * sun', at(2026, 1, 1)), at(2026, 1, 4, 8));
  // weekdays 09:00 from Friday evening -> Monday
  eq(nextRun('0 9 * * 1-5', at(2026, 1, 2, 10)), at(2026, 1, 5, 9));
  assert.deepEqual([...parse('0 0 * * 5-7').dows].sort(), [0, 5, 6]);
});

test('month ends roll over into the next month and year', () => {
  eq(nextRun('0 0 31 * *', at(2026, 4, 1)), at(2026, 5, 31));
  eq(nextRun('0 0 30 * *', at(2026, 2, 1)), at(2026, 3, 30));
  eq(nextRun('0 0 29 2 *', at(2026, 1, 1)), at(2028, 2, 29));
  eq(nextRun('59 23 31 12 *', at(2026, 12, 31, 23, 59)), at(2027, 12, 31, 23, 59));
  eq(nextRun('0 0 1 jan *', at(2026, 6, 15)), at(2027, 1, 1));
  assert.equal(nextRun('0 0 30 2 *', at(2026, 1, 1)), null);
});

test('a day of month and a day of week both restricted match either', () => {
  // 15th or Monday; from 2026-01-01 (Thu): first Monday is Jan 5
  eq(nextRun('0 0 15 * 1', at(2026, 1, 1)), at(2026, 1, 5));
  eq(nextRun('0 0 15 * 1', at(2026, 1, 12, 1)), at(2026, 1, 15));
});
