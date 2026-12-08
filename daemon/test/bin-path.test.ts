import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { findOnPath, searchPath } from '../src/lib/bin-path.ts';

const root = mkdtempSync(join(tmpdir(), 'ezai-path-'));
after(() => rmSync(root, { recursive: true, force: true }));

/** A folder under the temp root with the given files; `mode` decides whether they can be run. */
function folder(name: string, files: string[], mode = 0o755): string {
  const dir = join(root, name);
  mkdirSync(dir);
  for (const f of files) {
    writeFileSync(join(dir, f), '#!/bin/sh\n');
    chmodSync(join(dir, f), mode);
  }
  return dir;
}

test('searchPath: the given PATH first, then the usual install folders, each folder once', () => {
  const dirs = searchPath(['/usr/bin', '/opt/homebrew/bin', '', '/usr/bin'].join(delimiter)).split(delimiter);
  assert.deepEqual(dirs.slice(0, 2), ['/usr/bin', '/opt/homebrew/bin']);
  assert.deepEqual(dirs.slice(2), [join(homedir(), '.local/bin'), '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin']);
  assert.deepEqual(searchPath('').split(delimiter)[0], join(homedir(), '.local/bin'));
});

test('findOnPath: the first folder that holds a runnable file wins; a file that cannot be run is skipped', () => {
  const empty = folder('empty', []);
  const plain = folder('plain', ['tool'], 0o644);
  const first = folder('first', ['tool']);
  const second = folder('second', ['tool', 'other']);
  const path = [empty, join(root, 'missing'), plain, first, second].join(delimiter);
  assert.equal(findOnPath('tool', path), join(first, 'tool'));
  assert.equal(findOnPath('other', path), join(second, 'other'));
  assert.equal(findOnPath('absent', path), null);
  assert.equal(findOnPath('tool', undefined), null);
  assert.equal(findOnPath('tool', ''), null);
});
