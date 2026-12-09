// Skills from skills.sh and GitHub, against a local stand-in for both: search, where a skill is found, what an install writes.

import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { skillsDir, stagedSkillsDir } from '../src/core/config.ts';
import { mapLimit } from '../src/lib/concurrency.ts';
import { parseSource, safeRel, toSkillSlug } from '../src/lib/skill-hub.ts';
import { FAKE_REV, type FakeSkillHub, skillMd, startFakeSkillHub } from './fakes/fake-skill-hub.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon } from './helpers.ts';

let hub: FakeSkillHub;
let td: TestDaemon;
let c: TestClient;
before(async () => {
  hub = await startFakeSkillHub();
  td = await startTestDaemon(undefined, { engines: { skillHub: hub.urls } });
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
  await hub.close();
});
beforeEach(async () => {
  for (const s of (await c.request('skills.list')).skills) await c.request('skills.delete', { id: s.id });
  hub.repos = {
    'acme/tools': {
      'README.md': '# tools',
      'skills/alpha/SKILL.md': skillMd('alpha'),
      'skills/alpha/scripts/run.sh': 'echo alpha\n',
      'skills/alpha/node_modules/x/index.js': 'skipped',
      'skills/cat/beta/SKILL.md': skillMd('beta'),
      '.claude/skills/gamma/SKILL.md': skillMd('gamma'),
      '.agents/skills/delta/SKILL.md': skillMd('delta'),
      'skills/renamed/SKILL.md': skillMd('Fancy Name'),
      'deep/a/b/omega/SKILL.md': skillMd('omega'),
    },
    'acme/plugins': { 'plugins/p/skills/omega/SKILL.md': skillMd('omega'), 'plugins/p/skills/omega/notes.md': 'notes' },
    'acme/single': { 'SKILL.md': skillMd('single'), 'helper.py': 'print(1)\n' },
  };
  hub.search = { query: '', skills: [] };
  hub.searchStatus = 200;
  hub.redirect = null;
  hub.dropped = [];
});

test('parseSource: GitHub URLs and owner/repo[/path]; anything else is a search', () => {
  assert.deepEqual(parseSource('acme/tools'), { source: 'acme/tools' });
  assert.deepEqual(parseSource('acme/tools/skills/alpha'), { source: 'acme/tools', path: 'skills/alpha' });
  assert.deepEqual(parseSource('https://github.com/acme/tools.git'), { source: 'acme/tools' });
  assert.deepEqual(parseSource('github.com/acme/tools'), { source: 'acme/tools' });
  assert.deepEqual(parseSource('https://github.com/acme/tools/tree/main/skills/alpha'), {
    source: 'acme/tools',
    ref: 'main',
    path: 'skills/alpha',
  });
  assert.deepEqual(parseSource('https://github.com/acme/tools/blob/v1/skills/alpha/SKILL.md'), {
    source: 'acme/tools',
    ref: 'v1',
    path: 'skills/alpha',
  });
  for (const no of [
    'react',
    'react hooks',
    'https://gitlab.com/a/b',
    'acme/../x',
    'acme/tools/../../etc',
    'https://github.com/a/b/issues/1',
  ])
    assert.equal(parseSource(no), null, no);
  assert.equal(toSkillSlug('react:components'), 'reactcomponents');
  assert.equal(toSkillSlug('Fancy Name'), 'fancy-name');
  for (const bad of ['', '/a', 'a/../b', 'a//b', 'a\\b', './a', 'a/.']) assert.equal(safeRel(bad), false, bad);
  assert.equal(safeRel('a/b.c/.hidden'), true);
});

test('search: skills.sh results are checked field by field; a changed shape is "search unavailable"', async () => {
  hub.search = (q: string) => ({
    query: q,
    skills: [
      { id: 'acme/tools/alpha', source: 'acme/tools', skillId: 'alpha', name: 'alpha', installs: 1200 },
      { source: 'acme/tools', skillId: 'beta', name: 'beta\u001b[31m', installs: 3 },
      { source: '../etc', skillId: 'x', name: 'x', installs: 1 },
      { source: 'acme/tools', skillId: 'a/b', name: 'x', installs: 1 },
      { source: 'acme/tools', skillId: 'x', name: 7, installs: 1 },
      { source: 'acme/tools', skillId: 'x', name: 'x', installs: '1' },
      'junk',
    ],
  });
  assert.deepEqual(await c.request('skills.search', { q: 'al' }), [
    { source: 'acme/tools', skillId: 'alpha', name: 'alpha', installs: 1200 },
    { source: 'acme/tools', skillId: 'beta', name: 'beta [31m', installs: 3 },
  ]);
  assert.ok(hub.paths.includes('/api/search'));
  assert.equal((await c.raw('skills.search', { q: 'a' })).error?.code, 'bad_request');

  for (const body of [{ results: [] }, [], { skills: 'x' }, 'not json', { skills: [{ source: 'x' }] }]) {
    hub.search = body;
    const r = await c.raw('skills.search', { q: 'alpha' });
    assert.equal(r.error?.code, 'unavailable', JSON.stringify(body));
    assert.equal(r.error?.message, 'search unavailable');
  }
  hub.search = { skills: [] };
  assert.deepEqual(await c.request('skills.search', { q: 'nothing' }), []);
  hub.searchStatus = 500;
  assert.equal((await c.raw('skills.search', { q: 'alpha' })).error?.code, 'unavailable');
});

test('search: a pasted repository lists its skills where the skills CLI looks, a folder of it only what is in there', async () => {
  const listed = await c.request('skills.search', { q: 'https://github.com/acme/tools' });
  assert.deepEqual(
    listed.map((r) => [r.skillId, r.path, r.installs, r.ref]),
    [
      ['alpha', 'skills/alpha', null, FAKE_REV],
      ['fancy-name', 'skills/renamed', null, FAKE_REV],
      ['beta', 'skills/cat/beta', null, FAKE_REV],
      ['gamma', '.claude/skills/gamma', null, FAKE_REV],
      ['delta', '.agents/skills/delta', null, FAKE_REV],
    ],
  );
  assert.equal(listed[1]?.name, 'Fancy Name');
  assert.deepEqual(
    (await c.request('skills.search', { q: 'acme/tools/skills/cat' })).map((r) => r.name),
    ['beta'],
  );
  // nothing in the usual places: anywhere 5 deep
  assert.deepEqual(
    (await c.request('skills.search', { q: 'acme/plugins' })).map((r) => r.path),
    ['plugins/p/skills/omega'],
  );
  assert.equal((await c.raw('skills.search', { q: 'acme/nope' })).error?.code, 'not_found');
});

test('preview: finds the folder by name or by the slug of its frontmatter name, with its files and SKILL.md', async () => {
  const p = await c.request('skills.preview', { source: 'acme/tools', skillId: 'alpha' });
  assert.equal(p.path, 'skills/alpha');
  assert.equal(p.rev, FAKE_REV);
  assert.deepEqual(p.files, [
    { path: 'SKILL.md', size: Buffer.byteLength(skillMd('alpha')) },
    { path: 'scripts/run.sh', size: 11 },
  ]);
  assert.deepEqual(p.fields, { name: 'alpha', description: 'About alpha' });
  assert.equal(p.text, skillMd('alpha'));
  assert.equal(p.installAs, 'alpha');
  assert.equal(p.installed, false);
  assert.equal(p.fits, true);

  const where = async (source: string, skillId: string) => (await c.request('skills.preview', { source, skillId })).path;
  assert.equal(await where('acme/tools', 'beta'), 'skills/cat/beta');
  assert.equal(await where('acme/tools', 'gamma'), '.claude/skills/gamma');
  assert.equal(await where('acme/tools', 'delta'), '.agents/skills/delta');
  assert.equal(await where('acme/tools', 'fancy-name'), 'skills/renamed');
  assert.equal(await where('acme/plugins', 'omega'), 'plugins/p/skills/omega');
  assert.equal(await where('acme/single', 'single'), '');
  // the usual places have skills, so the deep one is not looked for
  assert.equal((await c.raw('skills.preview', { source: 'acme/tools', skillId: 'omega' })).error?.code, 'not_found');
  assert.equal((await c.raw('skills.preview', { source: 'acme/tools' })).error?.code, 'bad_request');
  assert.equal((await c.raw('skills.preview', { source: 'acme/tools', path: '../x' })).error?.code, 'bad_request');
  assert.equal((await c.raw('skills.preview', { source: 'not a repo', skillId: 'x' })).error?.code, 'bad_request');
});

test('install: only that folder, switched off and outside the shared folder until turned on; a name that is taken is a conflict', async () => {
  const s = await c.request('skills.install', { source: 'acme/tools', skillId: 'alpha', path: 'skills/alpha', ref: FAKE_REV });
  assert.equal(s.id, 'alpha');
  assert.equal(s.enabled, false);
  await c.waitEvent('skills.updated', (e) => e.skills.some((x) => x.id === 'alpha' && !x.enabled));
  // Codex outside ezAI reads the shared folder itself, so an unreviewed skill must not be there
  const dir = join(stagedSkillsDir(), 'alpha');
  assert.equal(s.folder, dir);
  assert.ok(!existsSync(join(skillsDir(), 'alpha')));
  assert.deepEqual(readdirSync(dir).sort(), ['SKILL.md', 'scripts']);
  assert.equal(readFileSync(join(dir, 'scripts/run.sh'), 'utf8'), 'echo alpha\n');
  assert.ok(!readdirSync(stagedSkillsDir()).some((n) => n.includes('.install')), 'no staging folder left');
  assert.equal((await c.request('skills.preview', { source: 'acme/tools', skillId: 'alpha' })).installed, true);

  const again = await c.raw('skills.install', { source: 'acme/tools', skillId: 'alpha' });
  assert.equal(again.error?.code, 'conflict');
  assert.equal((await c.raw('skills.create', { name: 'alpha', description: 'x' })).error?.code, 'conflict');

  // a scope change keeps it staged; turning it on moves it into the shared folder
  await c.request('skills.update', { id: 'alpha', scope: 'all' });
  assert.ok(existsSync(dir));
  const on = await c.request('skills.update', { id: 'alpha', enabled: true, scope: 'all' });
  assert.equal(on.enabled, true);
  assert.equal(on.folder, join(skillsDir(), 'alpha'));
  assert.ok(!existsSync(dir));
  assert.equal(readFileSync(join(skillsDir(), 'alpha', 'scripts/run.sh'), 'utf8'), 'echo alpha\n');
  assert.equal((await c.request('skills.update', { id: 'alpha', enabled: false })).folder, join(skillsDir(), 'alpha'));

  // a name that is no folder name becomes its slug; a whole repository with a SKILL.md at the root is one skill
  assert.equal((await c.request('skills.install', { source: 'acme/tools', skillId: 'fancy-name' })).id, 'fancy-name');
  const single = await c.request('skills.install', { source: 'acme/single', skillId: 'single' });
  assert.deepEqual(readdirSync(single.folder).sort(), ['SKILL.md', 'helper.py']);
});

test('install: links are left out, a path out of the folder and too many files or bytes refuse all of it', async () => {
  hub.repos['acme/odd'] = {
    'skills/linky/SKILL.md': skillMd('linky'),
    'skills/linky/secret': { link: '/etc/passwd' },
    'skills/escape/SKILL.md': skillMd('escape'),
    'skills/escape/../../../../outside.txt': 'x',
    'skills/many/SKILL.md': skillMd('many'),
    ...Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`skills/many/f${i}.txt`, 'x'])),
    'skills/huge/SKILL.md': skillMd('huge'),
    'skills/huge/blob.bin': { body: 'x', size: 21 * 1024 * 1024 },
    'skills/liar/SKILL.md': skillMd('liar'),
    'skills/liar/blob.bin': { body: 'y'.repeat(21 * 1024 * 1024), size: 10 },
  };
  const p = await c.request('skills.preview', { source: 'acme/odd', skillId: 'linky' });
  assert.deepEqual(p.links, ['secret']);
  assert.deepEqual(
    p.files.map((f) => f.path),
    ['SKILL.md'],
  );
  const linky = await c.request('skills.install', { source: 'acme/odd', skillId: 'linky' });
  assert.deepEqual(readdirSync(linky.folder), ['SKILL.md']);
  assert.ok(!existsSync(join(linky.folder, 'secret')));

  const leaving = await c.raw('skills.install', { source: 'acme/odd', skillId: 'escape' });
  assert.equal(leaving.error?.code, 'bad_request');
  assert.match(leaving.error?.message ?? '', /leaves the skill folder/);
  assert.ok(!existsSync(join(stagedSkillsDir(), 'escape')));
  assert.ok(!existsSync(join(skillsDir(), '..', '..', 'outside.txt')));

  assert.equal((await c.request('skills.preview', { source: 'acme/odd', skillId: 'many' })).fits, false);
  for (const id of ['many', 'huge', 'liar']) {
    const r = await c.raw('skills.install', { source: 'acme/odd', skillId: id });
    assert.equal(r.error?.code, 'bad_request', id);
    assert.match(r.error?.message ?? '', /500 files and 20 MB/);
    assert.ok(!existsSync(join(stagedSkillsDir(), id)), id);
  }
  assert.deepEqual(
    readdirSync(stagedSkillsDir()).filter((n) => !lstatSync(join(stagedSkillsDir(), n)).isDirectory() || n.startsWith('.')),
    [],
  );
});

test('install: a failed download stops the running ones at once instead of after their time limit', async () => {
  hub.repos['acme/stuck'] = {
    'skills/stuck/SKILL.md': skillMd('stuck'),
    'skills/stuck/a-slow.bin': { hang: true },
    'skills/stuck/b-broken.bin': { status: 500 },
  };
  const t0 = Date.now();
  const r = await c.raw('skills.install', { source: 'acme/stuck', skillId: 'stuck' });
  assert.ok(r.error, 'the install failed');
  assert.ok(Date.now() - t0 < 5000, `answered after ${Date.now() - t0} ms`);
  for (const deadline = Date.now() + 2000; !hub.dropped.length && Date.now() < deadline; ) await new Promise((x) => setTimeout(x, 10));
  assert.deepEqual(hub.dropped, ['skills/stuck/a-slow.bin']);
  assert.ok(!existsSync(join(stagedSkillsDir(), 'stuck')));
});

test('no redirect is followed: search, preview and install fail as "could not be reached" and never reach the target', async () => {
  hub.redirect = '/landed';
  hub.paths = [];
  for (const [op, params] of [
    ['skills.search', { q: 'alpha' }],
    ['skills.search', { q: 'acme/tools' }],
    ['skills.preview', { source: 'acme/tools', skillId: 'alpha' }],
    ['skills.install', { source: 'acme/tools', skillId: 'alpha' }],
  ] as const) {
    const r = await c.raw(op, params);
    assert.equal(r.error?.code, 'unavailable', op);
    assert.match(r.error?.message ?? '', /could not be reached/, op);
  }
  assert.ok(hub.paths.length > 0);
  assert.ok(!hub.paths.includes('/landed'), 'the redirect target was asked');
  assert.ok(!existsSync(join(stagedSkillsDir(), 'alpha')));
});

test('mapLimit: after a failure no item starts, and it rejects only once the running ones have ended', async () => {
  const started: number[] = [];
  const ended: number[] = [];
  let abortedSeen = 0;
  const run = mapLimit([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 3, async (i, signal) => {
    started.push(i);
    if (i === 0) throw new Error('first fails');
    await new Promise((r) => setTimeout(r, 30));
    if (signal.aborted) abortedSeen++;
    ended.push(i);
    return i;
  });
  await assert.rejects(run, /first fails/);
  assert.deepEqual(started, [0, 1, 2]);
  assert.deepEqual(ended.sort(), [1, 2], 'every running call ended before the rejection');
  assert.equal(abortedSeen, 2, 'the running calls were told to stop');
  assert.deepEqual(await mapLimit([3, 1, 2], 2, async (i) => i * 2), [6, 2, 4], 'in order');
});
