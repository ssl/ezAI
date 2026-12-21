import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseKeys } from '../src/lib/computer/keys.ts';

test('combos hold their modifiers for one key', () => {
  assert.deepEqual(parseKeys('cmd+space'), [{ code: 49, modifiers: ['cmd'] }]);
  assert.deepEqual(parseKeys('ctrl+shift+t'), [{ code: 17, modifiers: ['ctrl', 'shift'] }]);
  assert.deepEqual(parseKeys('cmd+alt+escape'), [{ code: 53, modifiers: ['cmd', 'alt'] }]);
  assert.deepEqual(parseKeys('a'), [{ code: 0, modifiers: [] }]);
  assert.deepEqual(parseKeys('cmd+1'), [{ code: 18, modifiers: ['cmd'] }]);
});

test('modifier aliases', () => {
  for (const m of ['cmd', 'command', 'meta', 'super', 'win', '⌘', 'Super_L'])
    assert.deepEqual(parseKeys(`${m}+c`), [{ code: 8, modifiers: ['cmd'] }], m);
  for (const m of ['ctrl', 'control', 'ctl', '^', 'Control_R'])
    assert.deepEqual(parseKeys(`${m}+c`), [{ code: 8, modifiers: ['ctrl'] }], m);
  for (const m of ['alt', 'option', 'opt', '⌥']) assert.deepEqual(parseKeys(`${m}+c`), [{ code: 8, modifiers: ['alt'] }], m);
  for (const m of ['shift', '⇧']) assert.deepEqual(parseKeys(`${m}+c`), [{ code: 8, modifiers: ['shift'] }], m);
  assert.deepEqual(parseKeys('fn+f'), [{ code: 3, modifiers: ['fn'] }]);
  assert.deepEqual(parseKeys('cmd+command+c'), [{ code: 8, modifiers: ['cmd'] }]);
});

test('named keys and xdotool names', () => {
  const codes = (spec: string) => parseKeys(spec).map((s) => s.code);
  assert.deepEqual(codes('Return enter KP_Enter tab space BackSpace backspace delete'), [36, 36, 76, 48, 49, 51, 51, 51]);
  assert.deepEqual(codes('forwarddelete del Escape esc'), [117, 117, 53, 53]);
  assert.deepEqual(codes('Up Down Left Right'), [126, 125, 123, 124]);
  assert.deepEqual(codes('Page_Up Page_Down pageup pagedown Home End'), [116, 121, 116, 121, 115, 119]);
  assert.deepEqual(codes('f1 f5 F12 f13 f20'), [122, 96, 111, 105, 90]);
  assert.deepEqual(codes('capslock help insert volumeup volumedown mute'), [57, 114, 114, 72, 73, 74]);
  assert.deepEqual(codes("- = [ ] \\ ; ' , . / `"), [27, 24, 33, 30, 42, 41, 39, 43, 47, 44, 50]);
  assert.deepEqual(codes('minus equal comma period slash semicolon grave backslash'), [27, 24, 43, 47, 44, 41, 50, 42]);
  assert.deepEqual(codes('0 5 9'), [29, 23, 25]);
});

test('shifted punctuation is its base key with shift', () => {
  const shifted: [string, number][] = [
    ['!', 18],
    ['@', 19],
    ['?', 44],
    [':', 41],
    ['"', 39],
    ['<', 43],
    ['>', 47],
    ['{', 33],
    ['}', 30],
    ['|', 42],
    ['_', 27],
    ['plus', 24],
    ['~', 50],
  ];
  for (const [k, code] of shifted) assert.deepEqual(parseKeys(k), [{ code, modifiers: ['shift'] }], k);
  assert.deepEqual(parseKeys('cmd+?'), [{ code: 44, modifiers: ['cmd', 'shift'] }]);
  assert.deepEqual(parseKeys('shift+plus'), [{ code: 24, modifiers: ['shift'] }]);
});

test('a combo of only modifiers presses the last one', () => {
  assert.deepEqual(parseKeys('cmd'), [{ code: 55, modifiers: [] }]);
  assert.deepEqual(parseKeys('shift alt ctrl fn'), [
    { code: 56, modifiers: [] },
    { code: 58, modifiers: [] },
    { code: 59, modifiers: [] },
    { code: 63, modifiers: [] },
  ]);
  assert.deepEqual(parseKeys('cmd+shift'), [{ code: 56, modifiers: ['cmd'] }]);
});

test('sequences, case and limits', () => {
  assert.deepEqual(parseKeys('  cmd+a   BackSpace '), [
    { code: 0, modifiers: ['cmd'] },
    { code: 51, modifiers: [] },
  ]);
  assert.deepEqual(parseKeys('CMD+Shift+T'), parseKeys('cmd+shift+t'));
  assert.deepEqual(parseKeys('RETURN'), parseKeys('return'));
  assert.equal(parseKeys(Array(32).fill('a').join(' ')).length, 32);
  assert.throws(() => parseKeys(Array(33).fill('a').join(' ')), /32/);
  assert.throws(() => parseKeys('   '), /No keys/);
});

test('unknown and malformed keys are refused by name', () => {
  assert.throws(() => parseKeys('cmd+bogus'), /Unknown key "bogus"/);
  assert.throws(() => parseKeys('Hyper_X'), /Unknown key "Hyper_X"/);
  assert.throws(() => parseKeys('cmd++'), /plus/);
  assert.throws(() => parseKeys('a+b'), /More than one key/);
});
