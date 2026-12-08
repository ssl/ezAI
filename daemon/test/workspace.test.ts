import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { createFileSearch, listCommands } from '../src/sessions/workspace.ts';
import { tempDir, within } from './helpers.ts';

test('searchFiles matches path words, skips node_modules and puts name matches first', () => {
  const d = tempDir('ws');
  mkdirSync(join(d, 'src/deep'), { recursive: true });
  mkdirSync(join(d, 'node_modules/x'), { recursive: true });
  writeFileSync(join(d, 'src/app.ts'), '');
  writeFileSync(join(d, 'src/deep/readme-app.md'), '');
  writeFileSync(join(d, 'node_modules/x/app.js'), '');
  const searchFiles = createFileSearch();
  assert.deepEqual(searchFiles(d, 'app'), ['src/app.ts', 'src/deep/readme-app.md']);
  assert.deepEqual(searchFiles(d, 'deep readme'), ['src/deep/readme-app.md']);
});

test('file search stops in a tree of directory symlink loops that holds no files', async () => {
  const d = tempDir('ws-loops');
  for (let n = 0; n < 6; n++) symlinkSync(d, join(d, `loop${n}`));
  // the walk is synchronous, so it runs in a worker that can be stopped when it does not end
  const module = new URL('../src/sessions/workspace.ts', import.meta.url).href;
  const worker = new Worker(
    `import(${JSON.stringify(module)}).then((m) => require('node:worker_threads').parentPort.postMessage(m.createFileSearch()(${JSON.stringify(d)}, 'note')))`,
    { eval: true },
  );
  try {
    const found = await within(once(worker, 'message'), 10_000, 'the walk');
    assert.deepEqual(found, [[]]);
  } finally {
    await worker.terminate();
  }
});

test('file search: keeps the listings of a bounded number of folders, and each search has its own', () => {
  const dirs = [1, 2, 3].map((n) => {
    const d = tempDir(`ws${n}`);
    writeFileSync(join(d, 'note.md'), '');
    return d;
  });
  const [first, second, third] = dirs;
  assert.ok(first && second && third);
  const search = createFileSearch({ maxRoots: 2 });
  for (const d of dirs) assert.deepEqual(search(d, 'note'), ['note.md']);
  for (const d of dirs) writeFileSync(join(d, 'note-2.md'), '');
  // the two newest listings are still held (and so a little stale); the oldest was dropped to make room and is read again
  assert.deepEqual(search(third, 'note'), ['note.md']);
  assert.deepEqual(search(second, 'note'), ['note.md']);
  assert.deepEqual(search(first, 'note'), ['note.md', 'note-2.md']);
  // another search (another daemon in the same process) shares nothing with the first
  assert.deepEqual(createFileSearch()(third, 'note'), ['note.md', 'note-2.md']);
});

test('listCommands: project commands and skills with descriptions; project overrides config dir', () => {
  const cfg = tempDir('cfg');
  const proj = tempDir('proj');
  mkdirSync(join(cfg, 'commands'));
  writeFileSync(join(cfg, 'commands/ship.md'), '---\ndescription: from config\n---\nbody');
  mkdirSync(join(proj, '.claude/commands'), { recursive: true });
  writeFileSync(join(proj, '.claude/commands/ship.md'), '---\ndescription: from project\nargument-hint: <env>\n---\nbody');
  mkdirSync(join(proj, '.claude/skills/pdf'), { recursive: true });
  writeFileSync(join(proj, '.claude/skills/pdf/SKILL.md'), '---\nname: pdf\ndescription: Make PDFs\n---\n');
  const list = listCommands(proj, cfg);
  assert.deepEqual(
    list.map((c) => [c.name, c.kind, c.description]),
    [
      ['pdf', 'skill', 'Make PDFs'],
      ['ship', 'command', 'from project'],
    ],
  );
  assert.equal(list[1]?.hint, '<env>');
});

test('syncGlobalSkills: links each global skill into the profile, keeps own folders, drops stale links', async (t) => {
  const { syncGlobalSkills } = await import('../src/sessions/workspace.ts');
  const { lstatSync, readdirSync, rmSync } = await import('node:fs');
  const g = tempDir('gs');
  const cfg = tempDir('gc');
  mkdirSync(join(g, 'hallmark'));
  writeFileSync(join(g, 'hallmark/SKILL.md'), '---\nname: hallmark\ndescription: Lint the UI\n---\n');
  mkdirSync(join(g, 'notaskill'));
  mkdirSync(join(cfg, 'skills/own'), { recursive: true });
  writeFileSync(join(cfg, 'skills/own/SKILL.md'), '---\nname: own\n---\n');
  syncGlobalSkills(g, cfg);
  assert.ok(lstatSync(join(cfg, 'skills/hallmark')).isSymbolicLink());
  assert.deepEqual(readdirSync(join(cfg, 'skills')).sort(), ['hallmark', 'own']);
  assert.equal(listCommands(null, cfg).find((c) => c.name === 'hallmark')?.description, 'Lint the UI');
  rmSync(join(g, 'hallmark'), { recursive: true });
  // a link into a folder that only starts with the same name is the profile's own
  const beside = `${g}-other`;
  t.after(() => rmSync(beside, { recursive: true, force: true }));
  mkdirSync(join(beside, 'kept'), { recursive: true });
  symlinkSync(join(beside, 'kept'), join(cfg, 'skills/kept'), 'dir');
  syncGlobalSkills(g, cfg);
  assert.deepEqual(readdirSync(join(cfg, 'skills')).sort(), ['kept', 'own']);
});

test('copyTranscript: copies the transcript into the same project folder, and refuses an id that is a path', async () => {
  const { copyTranscript } = await import('../src/sessions/transfer.ts');
  const { existsSync } = await import('node:fs');
  const from = tempDir('tf');
  const to = tempDir('tt');
  mkdirSync(join(from, 'projects/-proj'), { recursive: true });
  writeFileSync(join(from, 'projects/-proj/abc.jsonl'), '{}\n');
  writeFileSync(join(from, 'secret.jsonl'), 'x');
  copyTranscript(from, to, 'abc');
  assert.ok(existsSync(join(to, 'projects/-proj/abc.jsonl')));
  assert.throws(() => copyTranscript(from, to, '../../secret'), /not a file name/);
  assert.throws(() => copyTranscript(from, to, 'missing'), /not found/);
});

test('locateRelative: session folder first, then around the roots; newest wins; no traversal', async () => {
  const { locateRelative } = await import('../src/sessions/workspace.ts');
  const { utimesSync } = await import('node:fs');
  const root = tempDir('loc');
  mkdirSync(join(root, 'ezAI/docs/redesign'), { recursive: true });
  mkdirSync(join(root, 'other/docs/redesign'), { recursive: true });
  mkdirSync(join(root, 'node_modules/x/docs'), { recursive: true });
  writeFileSync(join(root, 'ezAI/docs/redesign/a.html'), 'x');
  writeFileSync(join(root, 'other/docs/redesign/a.html'), 'y');
  writeFileSync(join(root, 'node_modules/x/docs/z.html'), 'n');
  utimesSync(join(root, 'other/docs/redesign/a.html'), new Date(2020, 1, 1), new Date(2020, 1, 1));
  assert.equal(locateRelative('docs/redesign/a.html', [root], root), join(root, 'ezAI/docs/redesign/a.html')); // newest
  assert.equal(locateRelative('docs/redesign/a.html', [root], join(root, 'other')), join(root, 'other/docs/redesign/a.html')); // session folder first
  assert.equal(locateRelative('docs/z.html', [root], root), null); // node_modules is skipped
  assert.equal(locateRelative('../etc/passwd', [root], root), null);
});
