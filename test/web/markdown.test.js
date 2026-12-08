import assert from 'node:assert/strict';
import test from 'node:test';
import hljs from '@highlightjs/cdn-assets/es/highlight.min.js';
import { highlightCode, localLinkPath } from '../../web/components/session/markdown.js';

test('localLinkPath: a relative or file:// link to a file opens as a local file', () => {
  assert.equal(localLinkPath('docs/a.md'), 'docs/a.md');
  assert.equal(localLinkPath('./report.html#top'), './report.html');
  assert.equal(localLinkPath('file:///Users/x/caf%C3%A9.md'), '/Users/x/café.md');
  assert.equal(localLinkPath('FILE:///tmp/a.json:12'), '/tmp/a.json');
  assert.equal(localLinkPath('src/app.js:10:2'), 'src/app.js');
});

test('localLinkPath: a link that is not valid percent-encoding is taken as written instead of throwing', () => {
  assert.equal(localLinkPath('50%_done.md'), '50%_done.md');
  assert.equal(localLinkPath('file:///tmp/100%.txt'), '/tmp/100%.txt');
  assert.equal(localLinkPath('%E0%A4%A'), null);
});

test('localLinkPath: links to the web, within the page or with a script or data scheme are never local files', () => {
  for (const href of [
    'https://example.com/a.html',
    '//example.com/a.html',
    'mailto:me@example.com',
    '#section',
    '',
    'folder/',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)//a.js',
    'data:text/html,<script>alert(1)</script>.html',
    'vbscript:x.js',
  ])
    assert.equal(localLinkPath(href), null, href);
});

test('highlightCode gives what highlight.js gives, also when the same block comes by again', () => {
  const code = 'const a = 1;\nfunction f() { return "x"; }';
  const expected = hljs.highlight(code, { language: 'js', ignoreIllegals: true }).value;
  assert.match(expected, /hljs-keyword/);
  assert.equal(highlightCode(code, 'js'), expected);
  assert.equal(highlightCode(code, 'js'), expected);
  assert.notEqual(highlightCode(code, 'python'), expected, 'the language is part of what is remembered');
});

test('highlightCode keeps giving the right result after more blocks than it remembers', () => {
  const first = highlightCode('let n = 0;', 'js');
  assert.ok(first, 'js is a language highlight.js knows');
  for (let i = 1; i <= 300; i++) assert.equal(highlightCode(`let n = ${i};`, 'js'), first.replace('>0<', `>${i}<`));
  assert.equal(highlightCode('let n = 0;', 'js'), first);
});

test('highlightCode leaves a block without a known language plain', () => {
  assert.equal(highlightCode('x', ''), null);
  assert.equal(highlightCode('x', 'no-such-language'), null);
});
