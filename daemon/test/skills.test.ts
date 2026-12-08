// Skills: the folder and its settings, the links in each account's config dir, and what Claude Code and Codex are told.

import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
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
    const p = await cc.request('profiles.add', { type: 'chatgpt', label: 'chatgpt' });
    await cc.request('profiles.login', { id: p.id });
    await cc.waitEvent('profiles.login', (e) => e.id === p.id && e.ok);
    const g = await cc.request('profiles.add', { type: 'google', label: 'google' });
    await cc.request('skills.create', { name: 'mine', description: 'x' });
    await cc.request('skills.create', { name: 'not-mine', description: 'x', scope: [g.id] });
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
