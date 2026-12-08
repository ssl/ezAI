import assert from 'node:assert/strict';
import test from 'node:test';
import { pathLike, resolveFrom, safeDecode } from '../../web/core/paths.js';

test('pathLike recognises file paths, with or without a line number', () => {
  assert.equal(pathLike('docs/a.html'), 'docs/a.html');
  assert.equal(pathLike('  ~/x/y.css:12 '), '~/x/y.css');
  assert.equal(pathLike('/abs/file.json:3:14'), '/abs/file.json');
  assert.equal(pathLike('README.MD'), 'README.MD');
});

test('pathLike leaves everything else alone', () => {
  for (const s of [
    '',
    'npm install',
    'https://example.com/a.html',
    'file.unknownext',
    'a*.js',
    `${'x'.repeat(301)}.js`,
    'Array<string>.ts',
  ]) {
    assert.equal(pathLike(s), null, s.slice(0, 30));
  }
});

test('safeDecode decodes percent-encoding and gives text that is not valid encoding back as it is', () => {
  assert.equal(safeDecode('my%20file.md'), 'my file.md');
  assert.equal(safeDecode('caf%C3%A9'), 'café');
  assert.equal(safeDecode('50%_done.md'), '50%_done.md');
  assert.equal(safeDecode('%E0%A4%A'), '%E0%A4%A');
  assert.equal(safeDecode(''), '');
});

test('resolveFrom reads a path as written in a file: relative to the folder of that file', () => {
  assert.equal(resolveFrom('/work/docs/a.md', 'b.md'), '/work/docs/b.md');
  assert.equal(resolveFrom('/work/docs/a.md', './img/c.png'), '/work/docs/img/c.png');
  assert.equal(resolveFrom('/work/docs/a.md', '../README.md'), '/work/README.md');
  assert.equal(resolveFrom('/work/a.md', '../../../x.md'), '/x.md');
  assert.equal(resolveFrom('/work/docs/a.md', '/etc/hosts.txt'), '/etc/hosts.txt');
  assert.equal(resolveFrom('/work/docs/a.md', '~/notes.md'), '~/notes.md');
});
