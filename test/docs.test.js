// Links, npm scripts, test files and theming hooks named in the docs must exist.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const docs = [
  'README.md',
  ...readdirSync(join(root, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/${name}`),
];
const testFiles = ['daemon/test', 'e2e', 'test'].flatMap((dir) =>
  readdirSync(join(root, dir), { recursive: true }).map((path) => String(path).split('/').pop()),
);
const scripts = Object.keys(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts);

/**
 * Links inside fenced code blocks are examples, so they are skipped.
 * @param {string} text
 */
function prose(text) {
  return text.replace(/^```[\s\S]*?^```/gm, '');
}

for (const doc of docs) {
  const text = readFileSync(join(root, doc), 'utf8');

  test(`${doc}: relative links point at existing files`, () => {
    const missing = [];
    for (const [, target] of prose(text).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^([a-z]+:|#)/i.test(target)) continue;
      const path = target.split('#')[0];
      if (!existsSync(resolve(root, dirname(doc), path))) missing.push(target);
    }
    assert.deepEqual(missing, []);
  });

  test(`${doc}: mentioned npm scripts exist`, () => {
    const unknown = [];
    for (const [, name] of text.matchAll(/\bnpm run ([a-z][\w:-]*)/g)) {
      if (!scripts.includes(name)) unknown.push(name);
    }
    assert.deepEqual(unknown, []);
  });

  test(`${doc}: mentioned test files exist`, () => {
    const gone = [];
    for (const [, name] of text.matchAll(/`([\w-]+\.(?:test|spec)\.(?:ts|js))`/g)) {
      if (!testFiles.includes(name)) gone.push(name);
    }
    assert.deepEqual(gone, []);
  });
}

function webSource() {
  return readdirSync(join(root, 'web'), { recursive: true })
    .map(String)
    .filter((path) => /\.(js|html)$/.test(path) && !path.startsWith('vendor'))
    .map((path) => readFileSync(join(root, 'web', path), 'utf8'))
    .join('\n');
}

function documentedParts() {
  const text = readFileSync(join(root, 'docs/theming.md'), 'utf8');
  const section = text.split('### Hook list')[1].split(/^#/m)[0];
  const names = new Set();
  for (const line of section.split('\n')) {
    if (!line.startsWith('* **')) continue;
    for (const [, name] of line.matchAll(/`([a-z][a-z0-9-]*)`/g)) names.add(name);
  }
  return names;
}

test('docs/theming.md: every listed hook occurs in the web app', () => {
  const source = webSource();
  const gone = [...documentedParts()].filter((name) => !new RegExp(`['"]${name}['"]`).test(source));
  assert.deepEqual(gone, []);
});

test('docs/theming.md: every data-part the web app sets is listed', () => {
  const listed = documentedParts();
  const unlisted = new Set();
  for (const [, name] of webSource().matchAll(/['"]?data-part['"]?\s*[:=]\s*['"]([a-z][a-z0-9-]+)['"]/g)) {
    if (!listed.has(name)) unlisted.add(name);
  }
  assert.deepEqual([...unlisted], []);
});

test('web/styles: no rule styles a data-part that nothing creates', () => {
  const source = webSource();
  const dead = new Set();
  for (const file of readdirSync(join(root, 'web/styles'))) {
    for (const [, name] of readFileSync(join(root, 'web/styles', file), 'utf8').matchAll(/\[data-part="([^"]+)"\]/g)) {
      if (!new RegExp(`['"]${name}['"]`).test(source)) dead.add(name);
    }
  }
  assert.deepEqual([...dead], []);
});
