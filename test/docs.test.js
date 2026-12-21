// Links, npm scripts, test files and theming hooks named in the docs must exist, and every op and event must be documented.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const docs = [
  'README.md',
  'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md',
  'SECURITY.md',
  '.github/pull_request_template.md',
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

/**
 * The anchors GitHub gives the headings of a document.
 * @param {string} text
 */
function headings(text) {
  return new Set(
    [...prose(text).matchAll(/^#+ (.+)$/gm)].map(([, title]) =>
      title
        .toLowerCase()
        .replace(/[^\w\- ]/g, '')
        .replace(/ /g, '-'),
    ),
  );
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
    for (const [, target] of prose(text).matchAll(/<(?:a|img)\b[^>]*?\s(?:href|src)="([^"]+)"/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      if (target.startsWith('#')) {
        if (!headings(text).has(target.slice(1))) missing.push(target);
        continue;
      }
      if (!existsSync(resolve(root, dirname(doc), target.split('#')[0]))) missing.push(target);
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

/**
 * The keys of the one interface a protocol file declares, read as daemon/test/protocol-coverage.test.ts does.
 * @param {string} file
 * @param {string} declaration
 */
function protocolNames(file, declaration) {
  const source = readFileSync(join(root, 'protocol', file), 'utf8');
  const body = source.slice(source.indexOf(`export interface ${declaration} {`)).split('\n}\n')[0] ?? '';
  return [...body.matchAll(/^ {2}'?([A-Za-z][\w.]*)'?: /gm)].map((m) => m[1]);
}

/**
 * The names in the first column of the tables in some numbered sections of docs/protocol.md.
 * @param {string[]} headings
 */
function protocolRows(...headings) {
  const text = readFileSync(join(root, 'docs/protocol.md'), 'utf8');
  const names = new Set();
  for (const heading of headings) {
    const section = text.split(`\n## ${heading}`)[1]?.split(/\n## \d/)[0] ?? '';
    for (const [, cell] of section.matchAll(/^\| ([^|]+) \|/gm)) {
      for (const [, name] of cell.matchAll(/`([\w.]+)`/g)) names.add(name);
    }
  }
  return names;
}

test('docs/protocol.md: every op in protocol/ops.ts has a row', () => {
  const ops = protocolNames('ops.ts', 'OpResults');
  assert.ok(ops.length > 80, `only ${ops.length} ops found in protocol/ops.ts`);
  const rows = protocolRows('4. Operations', '9. Side browser', '10. Computer use');
  assert.deepEqual(
    ops.filter((op) => !rows.has(op)),
    [],
  );
});

test('docs/protocol.md: every event in protocol/events.ts has a row', () => {
  const events = protocolNames('events.ts', 'EventPayloads');
  assert.ok(events.length > 30, `only ${events.length} events found in protocol/events.ts`);
  const rows = protocolRows('5. Events');
  assert.deepEqual(
    events.filter((ev) => !rows.has(ev)),
    [],
  );
});
