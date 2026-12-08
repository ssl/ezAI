import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { stripAnsi } from '../src/lib/setup-token.ts';
import { slugId } from '../src/modules/accounts.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();
process.env.EZAI_FAKE_LOGIN_MS = '50';

const FAKE = `sk-ant-oat01-${'FAKE'.repeat(20)}`;
const PASTED = `sk-ant-oat01-${'PASTE'.repeat(16)}`;
let td: TestDaemon;
let c: TestClient;
let cwd: string;
before(async () => {
  td = await startTestDaemon();
  cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});
const idle = (sid: string) => c.waitEvent('session.updated', (e) => e.session.id === sid && e.session.status === 'idle');
const config = () => readFileSync(join(td.home, 'config.json'), 'utf8');

test('ids are derived from labels, and ANSI cursor moves become spaces', () => {
  assert.equal(slugId('Café 1', new Set()), 'cafe-1');
  assert.equal(slugId('Work', new Set(['work', 'work-2'])), 'work-3');
  assert.equal(slugId('!!!', new Set()), 'account');
  assert.equal(stripAnsi('\x1b[1mPaste\x1b[1Ccode\x1b[0m'), 'Paste code');
});

test('add an account: login link, code, token stored but never sent or logged', async () => {
  const start = await c.request('profiles.linkStart');
  assert.match(start.url, /^https:\/\/claude\.com\/cai\/oauth\/authorize\?.*state=/);
  const p = await c.request('profiles.linkFinish', { flowId: start.flowId, code: 'good-code#state', label: 'Personal', color: 3 });
  assert.deepEqual([p.id, p.label, p.type, p.color, p.hasSecret], ['personal', 'Personal', 'claude', 3, true]);
  assert.equal(await td.app.secrets.get('keychain:ezai/personal'), FAKE);
  const ev = await c.waitEvent('profiles.changed');
  assert.ok(ev.profiles.some((x) => x.id === 'personal'));
  const audit = await c.request('audit.list');
  for (const text of [JSON.stringify(p), JSON.stringify(ev), JSON.stringify(audit), config()]) {
    assert.ok(!text.includes('sk-ant') && !text.includes('good-code'));
  }
  assert.equal(
    (await c.raw('profiles.linkFinish', { flowId: start.flowId, code: 'good-code#state', label: 'X' })).error?.code,
    'not_found',
  );
});

test('bad input: a missing name keeps the login usable, a wrong code ends it', async () => {
  const { flowId } = await c.request('profiles.linkStart');
  assert.equal((await c.raw('profiles.linkFinish', { flowId, code: 'good-code#state' })).error?.code, 'bad_request');
  assert.equal((await c.raw('profiles.linkFinish', { flowId, code: 'has spaces\r', label: 'X' })).error?.code, 'bad_request');
  assert.equal((await c.raw('profiles.linkFinish', { flowId, code: 'wrong-code#state', label: 'X' })).error?.code, 'unavailable');
  assert.equal((await c.raw('profiles.linkFinish', { flowId, code: 'good-code#state', label: 'X' })).error?.code, 'not_found');
  assert.ok(!(await c.request('profiles.list')).some((x) => x.label === 'X'));
});

test('a login belongs to one client and can be cancelled', async () => {
  const other = await connect(td);
  const { flowId } = await c.request('profiles.linkStart');
  assert.equal((await other.raw('profiles.linkFinish', { flowId, code: 'good-code#state', label: 'X' })).error?.code, 'not_found');
  other.close();
  await c.request('profiles.linkCancel', { flowId });
  assert.equal((await c.raw('profiles.linkFinish', { flowId, code: 'good-code#state', label: 'X' })).error?.code, 'not_found');
});

test('paste a token: new account, wrapped lines accepted, re-link replaces it', async () => {
  assert.equal((await c.raw('profiles.setToken', { token: 'sk-ant-api03-nope', label: 'Work' })).error?.code, 'bad_request');
  const p = await c.request('profiles.setToken', { token: `${FAKE.slice(0, 40)}\n  ${FAKE.slice(40)}\n`, label: 'Work', isolated: true });
  assert.deepEqual([p.id, p.isolated], ['work', true]);
  assert.equal(await td.app.secrets.get('keychain:ezai/work'), FAKE);
  await c.request('profiles.setToken', { token: PASTED, id: 'work' });
  assert.equal(await td.app.secrets.get('keychain:ezai/work'), PASTED);
  assert.equal((await c.request('profiles.list')).filter((x) => x.label === 'Work').length, 1);
  assert.equal((await c.raw('profiles.setToken', { token: PASTED, id: 'local' })).error?.code, 'bad_request');
  assert.equal((await c.raw('profiles.setToken', { token: PASTED, id: 'nope' })).error?.code, 'not_found');
});

test('remove: blocked by an enabled routine, then deletes token and profile', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'work', cwd, prompt: 'hi' });
  await idle(s.id);
  const r = await c.request('routines.create', {
    name: 'n',
    cron: '0 3 * * *',
    enabled: true,
    profileId: 'work',
    cwd,
    prompt: 'x',
    permissionMode: 'plan',
    concurrency: 'skip',
  });
  assert.equal((await c.raw('profiles.remove', { id: 'work' })).error?.code, 'conflict');
  await c.request('routines.update', { id: r.id, enabled: false });
  await c.request('profiles.remove', { id: 'work' });
  assert.equal(await td.app.secrets.get('keychain:ezai/work'), null);
  assert.ok(!(await c.request('profiles.list')).some((x) => x.id === 'work'));
  assert.ok((await c.request('sessions.get', { id: s.id })).messages.length > 0);
  await c.request('profiles.remove', { id: 'local' }); // every account type can be removed from the app
  assert.ok(!(await c.request('profiles.list')).some((x) => x.id === 'local'));
});

test('client sign-in: an account whose environment cannot be built is refused, not left half signed in', async () => {
  const p = await c.request('profiles.add', { type: 'chatgpt', label: 'Blocked' });
  writeFileSync(join(td.home, `chatgpt-${p.id}`), 'a file where the config folder should be');
  assert.equal((await c.raw('profiles.login', { id: p.id })).error?.code, 'unavailable');
});

test('client sign-in: a failure while reporting the result stays inside the daemon', async () => {
  const p = await c.request('profiles.add', { type: 'chatgpt', label: 'Unreachable' });
  const emitTo = td.app.emitTo;
  let refused = 0;
  const reported = new Promise<void>((resolve) => {
    td.app.emitTo = () => {
      refused++;
      resolve();
      throw new Error('the client is gone');
    };
  });
  // nobody awaits the end of a sign-in, so a failure there would surface as an unhandled rejection
  const unhandled: unknown[] = [];
  const note = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', note);
  try {
    c.events.length = 0;
    await c.request('profiles.login', { id: p.id });
    await c.waitEvent('profiles.changed', (e) => e.profiles.some((x) => x.id === p.id && x.hasSecret));
    await reported;
    // a rejection nobody handles is raised once the event loop has gone round
    await new Promise((r) => setImmediate(r));
    assert.equal(refused, 1);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', note);
    td.app.emitTo = emitTo;
  }
});

test('client sign-in: a sign-in that cannot be saved is reported to the client as failed', async () => {
  const p = await c.request('profiles.add', { type: 'chatgpt', label: 'Unsaved' });
  // the config is written next to itself and moved into place: a folder in the way of that write makes the save fail
  const blocked = join(td.home, `config.json.${process.pid}.tmp`);
  mkdirSync(blocked);
  try {
    c.events.length = 0;
    await c.request('profiles.login', { id: p.id });
    const done = await c.waitEvent('profiles.login', (e) => e.id === p.id);
    assert.equal(done.ok, false);
    assert.match(done.error ?? '', /could not save the sign-in/);
  } finally {
    rmSync(blocked, { recursive: true });
  }
  assert.equal((await c.request('profiles.list')).find((x) => x.id === p.id)?.hasSecret, false);
});
