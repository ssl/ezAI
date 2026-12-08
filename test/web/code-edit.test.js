import assert from 'node:assert/strict';
import test from 'node:test';
import hljs from '@highlightjs/cdn-assets/es/highlight.min.js';
import {
  drawMode,
  indentUnit,
  LIVE_MAX_CHARS,
  languageFor,
  lineNumbers,
  measure,
  newlineIndent,
  RICH_MAX_CHARS,
  RICH_MAX_LINES,
  tabEdit,
} from '../../web/core/code-edit.js';

/**
 * Applies an edit the way the editor does and marks the selection: "a[b]c", or "a|c" for a caret.
 * @param {string} value
 * @param {import('../../web/core/code-edit.js').TextEdit | null} edit
 */
function applied(value, edit) {
  assert.ok(edit, 'there is something to change');
  const out = value.slice(0, edit.from) + edit.text + value.slice(edit.to);
  const mark = edit.start === edit.end ? '|' : `[${out.slice(edit.start, edit.end)}]`;
  return out.slice(0, edit.start) + mark + out.slice(edit.end);
}

test('languageFor: by extension or name, null for what is shown as plain text', () => {
  assert.equal(languageFor('/a/b/TODO.md'), 'markdown');
  assert.equal(languageFor('app.JS'), 'javascript');
  assert.equal(languageFor('daemon/src/cli.ts'), 'typescript');
  assert.equal(languageFor('index.html'), 'xml');
  assert.equal(languageFor('Makefile'), 'makefile');
  assert.equal(languageFor('notes.txt'), null);
  assert.equal(languageFor('LICENSE'), null);
  assert.equal(languageFor('weird.constructor'), null); // not a name inherited from Object
  assert.equal(languageFor('.gitignore'), null);
});

test('languageFor only names languages the vendored highlight.js has', () => {
  for (const name of ['a.sh', 'a.c', 'a.cpp', 'a.cs', 'a.css', 'a.diff', 'a.go', 'a.gql', 'a.toml', 'a.java', 'a.jsx', 'a.json', 'a.kt'])
    assert.ok(hljs.getLanguage(languageFor(name) ?? ''), name);
  for (const name of ['a.less', 'a.lua', 'a.mk', 'a.m', 'a.pl', 'a.php', 'a.py', 'a.r', 'a.rb', 'a.rs', 'a.scss', 'a.sql', 'a.swift'])
    assert.ok(hljs.getLanguage(languageFor(name) ?? ''), name);
  for (const name of ['a.tsx', 'a.vb', 'a.wat', 'a.svg', 'a.yml', 'a.md']) assert.ok(hljs.getLanguage(languageFor(name) ?? ''), name);
});

test('measure: lines and the longest line in cells, tabs and wide characters counted wide', () => {
  assert.deepEqual(measure(''), { lines: 1, cols: 0 });
  assert.deepEqual(measure('abc'), { lines: 1, cols: 3 });
  assert.deepEqual(measure('a\nbcd\n'), { lines: 3, cols: 3 });
  assert.deepEqual(measure('\tx', 4), { lines: 1, cols: 5 });
  assert.deepEqual(measure('日本'), { lines: 1, cols: 4 });
});

test('drawMode: colours per keystroke for small files, on pause for large ones, a plain box beyond the limits', () => {
  assert.equal(drawMode(100, 5, true), 'live');
  assert.equal(drawMode(LIVE_MAX_CHARS, 5, true), 'live');
  assert.equal(drawMode(LIVE_MAX_CHARS + 1, 5, true), 'lazy');
  assert.equal(drawMode(100, 5, false), 'text');
  assert.equal(drawMode(RICH_MAX_CHARS + 1, 5, true), 'plain');
  assert.equal(drawMode(100, RICH_MAX_LINES + 1, true), 'plain');
  assert.equal(drawMode(RICH_MAX_CHARS + 1, 5, false), 'plain');
});

test('lineNumbers: one number per line', () => {
  assert.equal(lineNumbers(1), '1');
  assert.equal(lineNumbers(3), '1\n2\n3');
});

test('indentUnit follows the file: tabs, four spaces, else two', () => {
  assert.equal(indentUnit('a\n\tb'), '\t');
  assert.equal(indentUnit('a {\n    b\n}'), '    ');
  assert.equal(indentUnit('a {\n  b\n}'), '  ');
  assert.equal(indentUnit('no indent at all'), '  ');
});

test('tabEdit: Tab at a caret or within one line types the indent', () => {
  assert.equal(applied('ab', tabEdit('ab', 1, 1, false, '  ')), 'a  |b');
  assert.equal(applied('abcd', tabEdit('abcd', 1, 3, false, '\t')), 'a\t|d');
});

test('tabEdit: Tab over several lines moves those lines in and keeps them selected', () => {
  const value = 'one\ntwo\n\nthree\nfour';
  // from inside "one" to inside "three": empty lines stay empty
  assert.equal(applied(value, tabEdit(value, 1, 11, false, '  ')), '  o[ne\n  two\n\n  th]ree\nfour');
  // a selection that ends at the start of a line leaves that line alone
  assert.equal(applied(value, tabEdit(value, 0, 8, false, '  ')), '[  one\n  two\n]\nthree\nfour');
});

test('tabEdit: Shift+Tab moves the touched lines out, by at most one step', () => {
  assert.equal(applied('    a', tabEdit('    a', 5, 5, true, '  ')), '  a|');
  assert.equal(applied(' a', tabEdit(' a', 2, 2, true, '  ')), 'a|');
  assert.equal(applied('\t\ta\n\tb', tabEdit('\t\ta\n\tb', 0, 6, true, '\t')), '[\ta\nb]');
  assert.equal(applied('  a\n    b', tabEdit('  a\n    b', 2, 9, true, '  ')), '[a\n  b]');
  // the caret never ends up before its line
  assert.equal(applied('x\n  a', tabEdit('x\n  a', 3, 3, true, '  ')), 'x\n|a');
  assert.equal(tabEdit('a\nb', 0, 3, true, '  '), null); // nothing to move out
});

test('newlineIndent: Enter keeps the indent of the line it leaves', () => {
  assert.equal(newlineIndent('  foo', 5), '\n  ');
  assert.equal(newlineIndent('a\n\t\tb', 5), '\n\t\t');
  assert.equal(newlineIndent('foo', 3), '\n');
  assert.equal(newlineIndent('    foo', 2), '\n  '); // only what is before the caret
});
