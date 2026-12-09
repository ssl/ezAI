// Skills: the folder and its settings, the links in each account's config dir, and what Claude Code and Codex are told.

import assert from 'node:assert/strict';
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import { skillsDir } from '../src/core/config.ts';
import { parseFrontmatter, skillMarkdown } from '../src/lib/frontmatter.ts';
import { codexSkillArgs } from '../src/sessions/codex-runtime.ts';
import { connect, partText, startTestDaemon, type TestClient, type TestDaemon, tempDir, useFakeEngines, within } from './helpers.ts';

useFakeEngines();
process.env.EZAI_FAKE_LOGIN_MS = '50';

let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push(
      { id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/sk-a', isolated: true },
      { id: 'b', label: 'B', type: 'claude', color: 2, secretRef: 'keychain:ezai/sk-b', isolated: true },
      { id: 's1', label: 'S1', type: 'claude', color: 3, secretRef: 'keychain:ezai/sk-s1' },
      { id: 's2', label: 'S2', type: 'claude', color: 4, secretRef: 'keychain:ezai/sk-s2' },
    );
  });
  for (const id of ['a', 'b', 's1', 's2']) await td.app.secrets.set(`keychain:ezai/sk-${id}`, 'dummy');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

async function clear(client = c) {
  for (const s of (await client.request('skills.list')).skills) await client.request('skills.delete', { id: s.id });
}
const linked = (profileId: string) => {
  const dir = join(td.app.service('profiles').configDirFor(profileId), 'skills');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};
const lastText = (messages: SessionMessage[]) =>
  partText(
    messages
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text')
      .at(-1),
  );
async function done(t: TestDaemon, sid: string) {
  assert.equal((await within(t.app.service('sessions').wait(sid), 15_000, `turn of ${sid}`)).status, 'idle');
}
async function reply(t: TestDaemon, client: TestClient, sid: string, prompt: string): Promise<string> {
  await client.request('sessions.send', { id: sid, prompt });
  await done(t, sid);
  return lastText((await client.request('sessions.get', { id: sid })).messages);
}

test('parseFrontmatter: quoted, folded, literal and continued values; nested maps skipped; the body after it', () => {
  const md = [
    '---',
    'name: pdf-tools',
    'description: "Make PDFs: merge, split"',
    "other: 'it''s'",
    'folded: >',
    '  one',
    '  two',
    '',
    '  three',
    'literal: |',
    '  a',
    '    b',
    'plain: first',
    '  second # a comment',
    'metadata:',
    '  version: 2',
    'argument-hint: [file]',
    '---',
    'Body text.',
  ].join('\r\n');
  const { fields, body } = parseFrontmatter(`﻿${md}`);
  assert.deepEqual(fields, {
    name: 'pdf-tools',
    description: 'Make PDFs: merge, split',
    other: "it's",
    folded: 'one two\nthree',
    literal: 'a\n  b',
    plain: 'first second',
    'argument-hint': '[file]',
  });
  assert.equal(body, 'Body text.');
  assert.deepEqual(parseFrontmatter('no frontmatter'), { fields: {}, body: 'no frontmatter' });
  assert.deepEqual(parseFrontmatter('---\n---\nx').fields, {});
  // what ezAI writes reads back the same, also text YAML would take for something else
  for (const d of ['Lint the UI', 'Use when: asked', 'true', '- dash', '42 things', 'a # b', 'line\nbreak']) {
    assert.deepEqual(parseFrontmatter(skillMarkdown('x', d, 'Do it.')).fields, { name: 'x', description: d.replace('\n', ' ') });
  }
  assert.match(skillMarkdown('x', 'y', '  Do it.\n\n'), /\n---\n\nDo it\.\n$/);
});

test('create, get, update and delete; the list reads the folder, also skills put there by hand', async () => {
  await clear();
  const made = await c.request('skills.create', { name: 'commit-style', description: 'How to write commits', instructions: 'Short.' });
  assert.equal(made.id, 'commit-style');
  assert.equal(made.name, 'commit-style');
  assert.equal(made.description, 'How to write commits');
  assert.equal(made.folder, join(skillsDir(), 'commit-style'));
  assert.equal(made.enabled, true);
  assert.equal(made.scope, 'all');
  await c.waitEvent('skills.updated', (e) => e.skills.some((s) => s.id === 'commit-style'));
  const detail = await c.request('skills.get', { id: 'commit-style' });
  assert.equal(detail.text, '---\nname: commit-style\ndescription: How to write commits\n---\n\nShort.\n');

  assert.equal((await c.raw('skills.create', { name: 'commit-style', description: 'again' })).error?.code, 'conflict');
  assert.equal((await c.raw('skills.create', { name: 'Bad Name', description: 'x' })).error?.code, 'bad_request');
  assert.equal((await c.raw('skills.create', { name: '../up', description: 'x' })).error?.code, 'bad_request');
  assert.equal((await c.raw('skills.create', { name: 'x', description: '  ' })).error?.code, 'bad_request');
  assert.equal((await c.raw('skills.create', { name: 'x', description: 'x', scope: ['nobody'] })).error?.code, 'not_found');
  assert.equal((await c.raw('skills.create', { name: 'x', description: 'x', scope: [] })).error?.code, 'bad_request');

  const edited = await c.request('skills.update', {
    id: 'commit-style',
    text: '---\nname: commits\ndescription: >\n  Commit\n  messages\n---\nLonger.\n',
  });
  assert.equal(edited.name, 'commits');
  assert.equal(edited.description, 'Commit messages');
  assert.equal(
    readFileSync(join(skillsDir(), 'commit-style', 'SKILL.md'), 'utf8'),
    '---\nname: commits\ndescription: >\n  Commit\n  messages\n---\nLonger.\n',
  );
  assert.equal((await c.raw('skills.update', { id: 'commit-style', text: '  ' })).error?.code, 'bad_request');
  assert.equal((await c.raw('skills.update', { id: 'nope', enabled: false })).error?.code, 'not_found');

  // by hand: a folder without SKILL.md and a hidden one are no skills
  mkdirSync(join(skillsDir(), 'by-hand'));
  writeFileSync(join(skillsDir(), 'by-hand', 'SKILL.md'), '---\ndescription: Made outside\n---\n');
  mkdirSync(join(skillsDir(), 'empty'));
  mkdirSync(join(skillsDir(), '.hidden'));
  writeFileSync(join(skillsDir(), '.hidden', 'SKILL.md'), 'x');
  const { dir, skills } = await c.request('skills.list');
  assert.equal(dir, skillsDir());
  assert.deepEqual(
    skills.map((s) => [s.id, s.name, s.description]),
    [
      ['by-hand', 'by-hand', 'Made outside'],
      ['commit-style', 'commits', 'Commit messages'],
    ],
  );

  // a link in the folder goes, its target stays
  const elsewhere = tempDir('skill-target');
  writeFileSync(join(elsewhere, 'SKILL.md'), '---\nname: linked\n---\n');
  symlinkSync(elsewhere, join(skillsDir(), 'linked'), 'dir');
  await c.request('skills.delete', { id: 'linked' });
  assert.ok(existsSync(join(elsewhere, 'SKILL.md')));
  await c.request('skills.delete', { id: 'commit-style' });
  assert.ok(!existsSync(join(skillsDir(), 'commit-style')));
  assert.equal((await c.raw('skills.delete', { id: 'commit-style' })).error?.code, 'not_found');
  // a new skill of an old name starts with fresh settings
  await c.request('skills.create', { name: 'again', description: 'x', enabled: false });
  await c.request('skills.delete', { id: 'again' });
  assert.equal((await c.request('skills.create', { name: 'again', description: 'x' })).enabled, true);
  await clear();
});

test('import: a folder inside the file roots is copied without links and git; outside the roots it is refused', async () => {
  await clear();
  const src = join(td.home, 'work', 'my-skill');
  mkdirSync(join(src, 'scripts'), { recursive: true });
  mkdirSync(join(src, '.git'));
  writeFileSync(join(src, 'SKILL.md'), '---\nname: imported\ndescription: From a folder\n---\nRun the script.\n');
  writeFileSync(join(src, 'scripts', 'run.sh'), 'echo hi\n');
  writeFileSync(join(src, '.git', 'HEAD'), 'x');
  symlinkSync('/etc/hosts', join(src, 'hosts'));
  const s = await c.request('skills.import', { path: src, scope: ['a'] });
  assert.equal(s.id, 'imported');
  assert.deepEqual(s.scope, ['a']);
  assert.deepEqual(readdirSync(join(skillsDir(), 'imported')).sort(), ['SKILL.md', 'scripts']);
  assert.equal(readFileSync(join(skillsDir(), 'imported', 'scripts', 'run.sh'), 'utf8'), 'echo hi\n');
  assert.equal((await c.raw('skills.import', { path: src })).error?.code, 'conflict');
  assert.equal((await c.raw('skills.import', { path: tempDir('outside') })).error?.code, 'forbidden');
  mkdirSync(join(td.home, 'work', 'no-skill'));
  assert.equal((await c.raw('skills.import', { path: join(td.home, 'work', 'no-skill') })).error?.code, 'bad_request');
  assert.equal((await c.raw('skills.import', { path: join(skillsDir(), 'imported') })).error?.code, 'bad_request');
  await clear();
});

test('import limits: more than 500 files or 20 MB is refused, and nothing is left in the skills folder', async () => {
  await clear();
  const many = join(td.home, 'work', 'many-files');
  mkdirSync(many, { recursive: true });
  writeFileSync(join(many, 'SKILL.md'), '---\nname: many-files\ndescription: x\n---\n');
  for (let i = 0; i < 500; i++) writeFileSync(join(many, `f${i}.txt`), '');
  const tooMany = await c.raw('skills.import', { path: many });
  assert.equal(tooMany.error?.code, 'bad_request');
  assert.match(tooMany.error?.message ?? '', /500 files and 20 MB/);
  unlinkSync(join(many, 'f0.txt'));
  assert.equal((await c.request('skills.import', { path: many })).id, 'many-files', '500 files is the limit, not over it');

  const big = join(td.home, 'work', 'big-skill');
  mkdirSync(big, { recursive: true });
  writeFileSync(join(big, 'SKILL.md'), '---\nname: big-skill\ndescription: x\n---\n');
  writeFileSync(join(big, 'data.bin'), '');
  truncateSync(join(big, 'data.bin'), 20 * 1024 * 1024);
  assert.equal((await c.raw('skills.import', { path: big })).error?.code, 'bad_request', 'SKILL.md plus 20 MB is over');
  assert.ok(!readdirSync(skillsDir()).some((n) => n.includes('big-skill')));
  rmSync(many, { recursive: true });
  rmSync(big, { recursive: true });
  await clear();
});

test('an import copies into a hidden folder first, so no scan lists a half-copied skill', async () => {
  await clear();
  const src = join(td.home, 'work', 'hidden-copy');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'SKILL.md'), '---\nname: hidden-copy\ndescription: x\n---\n');
  const written: string[] = [];
  const original = fs.writeFileSync;
  mock.method(fs, 'writeFileSync', (file: fs.PathOrFileDescriptor, ...rest: [never, never]) => {
    if (typeof file === 'string' && file.startsWith(skillsDir())) written.push(file.slice(skillsDir().length + 1));
    return original(file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await c.request('skills.import', { path: src });
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(written.length > 0);
  for (const w of written) assert.ok(w.startsWith('.hidden-copy.'), w);
  await clear();
});

test('configDirFor links nothing; a sync with no change links nothing; a skill change syncs the links; an unchanged SKILL.md is not read again', async () => {
  await clear();
  await c.request('skills.create', { name: 'kept', description: 'x', scope: ['a'] });
  const profiles = td.app.service('profiles');
  const link = join(profiles.configDirFor('a'), 'skills', 'kept');
  assert.ok(lstatSync(link).isSymbolicLink(), 'skills.create syncs');
  unlinkSync(link);
  profiles.configDirFor('a');
  assert.ok(!existsSync(link), 'the getter has no side effect');
  profiles.syncSkills('a');
  assert.ok(!existsSync(link), 'an unchanged set is not linked again');
  await c.request('skills.create', { name: 'other', description: 'x', scope: ['b'] });
  assert.ok(lstatSync(link).isSymbolicLink(), 'a change links every account again');

  const skills = td.app.service('skills');
  const before = skills.keyFor('a');
  const file = join(skillsDir(), 'kept', 'SKILL.md');
  const reads: string[] = [];
  const original = fs.readFileSync;
  mock.method(fs, 'readFileSync', (path: fs.PathOrFileDescriptor, ...rest: [never]) => {
    if (path === file) reads.push(String(path));
    return original(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    skills.keyFor('a');
    skills.offFor('a');
    assert.equal(reads.length, 0, 'unchanged: read from the cache');
    // edited outside ezAI: the key follows
    writeFileSync(file, '---\nname: kept\ndescription: edited by hand\n---\n');
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.notEqual(skills.keyFor('a'), before);
    assert.equal(reads.length, 1);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  await clear();
});

test('skills.update checks the scope before it writes SKILL.md', async () => {
  await clear();
  await c.request('skills.create', { name: 'guarded', description: 'x' });
  const file = join(skillsDir(), 'guarded', 'SKILL.md');
  const was = readFileSync(file, 'utf8');
  const err = await c.raw('skills.update', { id: 'guarded', text: '---\nname: guarded\n---\nNEW', scope: ['ghost'] });
  assert.equal(err.error?.code, 'not_found');
  assert.equal(readFileSync(file, 'utf8'), was);
  assert.equal((await c.raw('skills.update', { id: 'x'.repeat(65) })).error?.code, 'bad_request', 'an id is as long as a name at most');
  await clear();
});

test('sync: links follow on/off and scope per config dir, a shared dir gets what any of its accounts has, own folders stay', async () => {
  await clear();
  mkdirSync(join(td.app.service('profiles').configDirFor('a'), 'skills', 'own'), { recursive: true });
  await c.request('skills.create', { name: 'everyone', description: 'x' });
  await c.request('skills.create', { name: 'only-a', description: 'x', scope: ['a'] });
  await c.request('skills.create', { name: 'only-s2', description: 'x', scope: ['s2'] });
  assert.deepEqual(linked('a'), ['everyone', 'only-a', 'own']);
  assert.deepEqual(linked('b'), ['everyone']);
  assert.deepEqual(linked('s1'), ['everyone', 'only-s2']);
  assert.ok(lstatSync(join(td.app.service('profiles').configDirFor('a'), 'skills', 'everyone')).isSymbolicLink());

  await c.request('skills.update', { id: 'everyone', enabled: false });
  assert.deepEqual(linked('a'), ['only-a', 'own']);
  assert.deepEqual(linked('b'), []);
  await c.request('skills.update', { id: 'only-a', scope: ['b'] });
  assert.deepEqual(linked('a'), ['own']);
  assert.deepEqual(linked('b'), ['only-a']);
  await c.request('skills.update', { id: 'everyone', enabled: true });
  assert.deepEqual(linked('b'), ['everyone', 'only-a']);
  await c.request('skills.delete', { id: 'everyone' });
  assert.deepEqual(linked('b'), ['only-a']);

  // keys: what the account has, off skills included, so either change restarts the process
  const skills = td.app.service('skills');
  const keyA = skills.keyFor('a');
  const keyB = skills.keyFor('b');
  assert.ok(keyA && keyB && keyA !== keyB);
  assert.deepEqual(skills.offFor('a'), [join(skillsDir(), 'only-a', 'SKILL.md'), join(skillsDir(), 'only-s2', 'SKILL.md')]);
  await c.request('skills.update', { id: 'only-a', text: '---\nname: only-a\ndescription: changed\n---\n' });
  assert.notEqual(skills.keyFor('b'), keyB);
  assert.equal(skills.keyFor('a'), keyA, 'a skill an account does not have changes nothing for it');
  await clear();
  assert.equal(skills.keyFor('a'), null);
});

test('a removed account leaves every scope; Claude Code sessions see their skills, the next turn a change', async () => {
  await clear();
  await c.request('skills.create', { name: 'for-b', description: 'x', scope: ['a', 'b'] });
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'b', prompt: '[skills]' });
  await done(td, s.id);
  const first = lastText((await c.request('sessions.get', { id: s.id })).messages);
  assert.match(first, /^Skills: for-b key: [0-9a-f]{16}$/);
  const commands = await c.request('sessions.commands', { id: s.id });
  assert.ok(commands.commands.some((x) => x.name === 'for-b' && x.kind === 'skill'));
  await c.request('skills.update', { id: 'for-b', enabled: false });
  assert.match(await reply(td, c, s.id, '[skills]'), /^Skills: none key: [0-9a-f]{16}$/);
  assert.notEqual(await reply(td, c, s.id, '[skills]'), first);

  const extra = await c.request('profiles.add', { type: 'chatgpt', label: 'gone' });
  await c.request('skills.update', { id: 'for-b', scope: ['b', extra.id] });
  await c.request('profiles.remove', { id: extra.id });
  const told = await c.waitEvent('skills.updated', (e) =>
    e.skills.some((x) => x.id === 'for-b' && Array.isArray(x.scope) && x.scope.length === 1),
  );
  assert.deepEqual(told.skills.find((x) => x.id === 'for-b')?.scope, ['b']);
  await clear();
});

test('sessions.commands lists the skills of an account added after them', async () => {
  await clear();
  await c.request('skills.create', { name: 'before-account', description: 'x' });
  const p = await c.request('profiles.add', { type: 'chatgpt', label: 'later' });
  try {
    const { commands } = await c.request('sessions.commands', { profileId: p.id });
    assert.ok(commands.some((x) => x.name === 'before-account' && x.kind === 'skill'));
  } finally {
    await c.request('profiles.remove', { id: p.id });
    await clear();
  }
});

test('codexSkillArgs: one -c override with a path selector per skill', () => {
  assert.deepEqual(codexSkillArgs(undefined), []);
  assert.deepEqual(codexSkillArgs([]), []);
  assert.deepEqual(codexSkillArgs(['/s/a/SKILL.md', '/s/"b"/SKILL.md']), [
    '-c',
    'skills.config=[{path="/s/a/SKILL.md",enabled=false},{path="/s/\\"b\\"/SKILL.md",enabled=false}]',
  ]);
});

test('Codex: CODEX_HOME/skills has the account skills, the others are switched off by path; Google gets no skills', async () => {
  const t = await startTestDaemon();
  const cc = await connect(t);
  try {
    const g = await cc.request('profiles.add', { type: 'google', label: 'google' });
    await cc.request('skills.create', { name: 'not-mine', description: 'x', scope: [g.id] });
    await cc.request('skills.create', { name: 'mine', description: 'x' });
    // added after the skills: the turn links them
    const p = await cc.request('profiles.add', { type: 'chatgpt', label: 'chatgpt' });
    await cc.request('profiles.login', { id: p.id });
    await cc.waitEvent('profiles.login', (e) => e.id === p.id && e.ok);
    const s = await cc.request('sessions.create', { kind: 'code', profileId: p.id, prompt: '[skills]' });
    await done(t, s.id);
    const report = JSON.parse(lastText((await cc.request('sessions.get', { id: s.id })).messages));
    assert.deepEqual(report.linked, ['mine']);
    assert.equal(report.config, `skills.config=[{path=${JSON.stringify(join(skillsDir(), 'not-mine', 'SKILL.md'))},enabled=false}]`);
    // a change starts a new Codex with the new set
    await cc.request('skills.update', { id: 'not-mine', scope: 'all' });
    assert.deepEqual(JSON.parse(await reply(t, cc, s.id, '[skills]')), { linked: ['mine', 'not-mine'], config: null });
    assert.ok(!existsSync(join(t.app.service('profiles').configDirFor(g.id), 'skills')));
  } finally {
    cc.close();
    await t.stop();
  }
});
