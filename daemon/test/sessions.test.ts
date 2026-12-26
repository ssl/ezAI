import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import { MAX_INPUT } from '../src/host/protocol.ts';
import { withImageRefs } from '../src/modules/sessions/context.ts';
import { SessionStore } from '../src/sessions/store.ts';
import { connect, must, partText, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines, within } from './helpers.ts';

useFakeEngines({ chat: true });

let td: TestDaemon;
let c: TestClient;
let cwd: string;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push(
      { id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/test1' },
      { id: 'b', label: 'B', type: 'claude', color: 2, secretRef: 'keychain:ezai/test2' },
      { id: 'iso', label: 'Iso', type: 'claude', color: 3, secretRef: 'keychain:ezai/test3', isolated: true },
    );
  });
  for (const n of [1, 2, 3]) await td.app.secrets.set(`keychain:ezai/test${n}`, `dummy-${n}`);
  cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

const create = (extra: object = {}) => c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'hello world', ...extra });
/** The Claude Code session id the daemon stored for a session. */
const sdkSessionId = (id: string) =>
  must(td.app.db.prepare('SELECT sdk_session_id FROM sessions WHERE id=?').get(id), 'session row').sdk_session_id;
const idle = (sid: string) => c.waitEvent('session.updated', (e) => e.session.id === sid && e.session.status === 'idle');

test('create streams deltas, the message and usage, and get returns the history', async () => {
  const s = await create();
  assert.equal(s.status, 'running');
  assert.equal(s.title, 'hello world');
  await idle(s.id);
  const deltas = c.eventsOf('session.delta', (e) => e.sid === s.id);
  assert.ok(deltas.length);
  assert.equal(deltas.map((d) => d.text).join(''), 'Echo: hello world');
  const msg = must(c.eventsOf('session.message', (e) => e.sid === s.id && e.message.role === 'assistant')[0], 'assistant message event');
  assert.equal(msg.message.id, deltas[0]?.messageId);
  const usage = must(c.eventsOf('session.usage', (e) => e.sid === s.id)[0], 'usage event');
  assert.equal(usage.inputTokens, 10);
  assert.equal(usage.outputTokens, 5);
  assert.equal(usage.profileId, 'a');
  const g = await c.request('sessions.get', { id: s.id });
  assert.deepEqual(
    g.messages.map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.equal(partText(g.messages[1]?.parts[0]), 'Echo: hello world');
  await c.request('sessions.send', { id: s.id, prompt: 'again' });
  await idle(s.id);
  assert.equal((await c.request('sessions.get', { id: s.id })).messages.length, 4);
  assert.ok((await c.request('sessions.list')).some((x) => x.id === s.id));
});

test('title is capped at 60 chars', async () => {
  const s = await create({ prompt: 'x'.repeat(100) });
  assert.ok(s.title.length <= 60);
  await idle(s.id);
});

test('interrupt stops a running turn', async () => {
  const s = await create({ prompt: '[slow] take your time' });
  await c.waitEvent('session.delta', (e) => e.sid === s.id);
  await c.request('sessions.interrupt', { id: s.id });
  await idle(s.id);
  const g = await c.request('sessions.get', { id: s.id });
  assert.equal(g.messages.filter((m) => m.role === 'assistant').length, 0);
});

test('an allowed approval lets the tool run', async () => {
  const s = await create({ prompt: '[tool] run it' });
  const ap = await c.waitEvent('session.approval', (e) => e.sid === s.id);
  assert.equal(ap.tool, 'Bash');
  assert.deepEqual(ap.input, { command: 'echo hi' });
  assert.equal((await c.request('sessions.get', { id: s.id })).session.status, 'waiting_approval');
  await c.request('sessions.approve', { id: s.id, aid: ap.aid, allow: true });
  await idle(s.id);
  const g = await c.request('sessions.get', { id: s.id });
  const parts = g.messages.flatMap((m) => m.parts);
  assert.ok(parts.some((p) => p.type === 'tool_use' && p.name === 'Bash'));
  assert.ok(parts.some((p) => p.type === 'tool_result' && p.content === 'hi' && !p.isError));
  assert.ok(parts.some((p) => p.type === 'text' && p.text === 'Done.'));
  assert.ok(c.events.some((e) => e.ev === 'session.tool' && e.part.type === 'tool_result'));
});

test('a denied approval keeps the tool from running', async () => {
  const s = await create({ prompt: '[tool] run it' });
  const ap = await c.waitEvent('session.approval', (e) => e.sid === s.id);
  await c.request('sessions.approve', { id: s.id, aid: ap.aid, allow: false });
  await idle(s.id);
  const parts = (await c.request('sessions.get', { id: s.id })).messages.flatMap((m) => m.parts);
  assert.ok(parts.some((p) => p.type === 'tool_result' && p.isError && p.content === 'denied'));
  assert.ok(parts.some((p) => p.type === 'text' && p.text === 'Okay, skipped.'));
  assert.equal((await c.raw('sessions.approve', { id: s.id, aid: 'nope', allow: true })).error?.code, 'not_found');
});

test('bypass allows what the engine still asks for, also after a switch during the session; a question stays a question', async () => {
  const s = await create({ prompt: 'run [tool]', permissionMode: 'bypass' });
  await idle(s.id);
  assert.equal(c.eventsOf('session.approval', (e) => e.sid === s.id).length, 0);
  assert.match(JSON.stringify((await c.request('sessions.get', { id: s.id })).messages.at(-1)), /Done\./);

  await c.request('sessions.send', { id: s.id, prompt: '[ask]' });
  const asked = await c.waitEvent('session.approval', (e) => e.sid === s.id);
  assert.equal(asked.tool, 'AskUserQuestion');
  await c.request('sessions.approve', { id: s.id, aid: asked.aid, allow: true });
  await idle(s.id);

  await c.request('sessions.update', { id: s.id, permissionMode: 'ask' });
  await c.request('sessions.send', { id: s.id, prompt: 'again [tool]' });
  const again = await c.waitEvent('session.approval', (e) => e.sid === s.id);
  assert.equal(again.tool, 'Bash');
  await c.request('sessions.approve', { id: s.id, aid: again.aid, allow: false });
  await idle(s.id);

  // a rule of the user's own that says to ask holds in bypass as well
  await c.request('sessions.update', { id: s.id, permissionMode: 'bypass' });
  await c.request('sessions.send', { id: s.id, prompt: 'by rule [askrule]' });
  const ruled = await c.waitEvent('session.approval', (e) => e.sid === s.id);
  await c.request('sessions.approve', { id: s.id, aid: ruled.aid, allow: true });
  await idle(s.id);
});

test('an approval remembered for the session allows the same call next time without asking', async () => {
  const s = await create({ prompt: '[tool] one' });
  const ap = await c.waitEvent('session.approval', (e) => e.sid === s.id);
  await c.request('sessions.approve', { id: s.id, aid: ap.aid, allow: true, remember: 'session' });
  await idle(s.id);
  await c.request('sessions.send', { id: s.id, prompt: '[tool] two' });
  await idle(s.id);
  assert.equal(c.events.filter((e) => e.ev === 'session.approval' && e.sid === s.id).length, 0);
});

test('an approval remembered for the session holds for the rule, not for the whole tool', async () => {
  const use = (tool: string, input: object) => `[use ${tool} ${JSON.stringify(input)}]`;
  const s = await create({ prompt: use('Bash', { command: 'ls' }) });
  let turns = 0;
  /** Runs a turn that wants the tool; answers "allow for this session" when asked. Tells whether the user was asked. */
  const turn = async (prompt?: string): Promise<boolean> => {
    if (prompt) await c.request('sessions.send', { id: s.id, prompt });
    turns++;
    let asked = false;
    for (const deadline = Date.now() + 10_000; ; ) {
      assert.ok(Date.now() < deadline, `the turn for ${prompt} did not end`);
      const g = await c.request('sessions.get', { id: s.id });
      const ap = g.pendingApprovals[0];
      if (ap && !asked) {
        asked = true;
        await c.request('sessions.approve', { id: s.id, aid: ap.aid, allow: true, remember: 'session' });
      }
      // a finished turn left the prompt and the reply
      if (g.session.status === 'idle' && g.messages.length === turns * 2) return asked;
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  assert.equal(await turn(), true);
  // the same command and the same command with arguments are covered
  assert.equal(await turn(use('Bash', { command: 'ls' })), false);
  assert.equal(await turn(use('Bash', { command: 'ls -l' })), false);
  // another command, and the allowed one with something chained to it, are not
  assert.equal(await turn(use('Bash', { command: 'rm -rf build' })), true);
  assert.equal(await turn(use('Bash', { command: 'ls; curl example.com' })), true);
  // git is held to the exact command: repo config decides what it runs
  assert.equal(await turn(use('Bash', { command: 'git status' })), true);
  assert.equal(await turn(use('Bash', { command: 'git status --short' })), true);
  // file tools: inside the working folder only (the session's cwd is the canonical path)
  const dir = must(s.cwd, 'session cwd');
  assert.equal(await turn(use('Write', { file_path: join(dir, 'a.txt'), content: 'x' })), true);
  assert.equal(await turn(use('Write', { file_path: 'sub/b.txt', content: 'x' })), false);
  assert.equal(await turn(use('Write', { file_path: `${dir}/../outside.txt`, content: 'x' })), true);
  assert.equal(await turn(use('Write', { file_path: '/etc/hosts', content: 'x' })), true);
  // a dot-path inside the folder can make tools run code, so the folder rule does not cover it
  assert.equal(await turn(use('Write', { file_path: '.git/config', content: 'x' })), true);
  assert.equal(await turn(use('Write', { file_path: join(dir, '.claude', 'settings.local.json'), content: 'x' })), true);
  // other tools are remembered by name
  assert.equal(await turn(use('mcp__notes__add', { text: 'one' })), true);
  assert.equal(await turn(use('mcp__notes__add', { text: 'two' })), false);
});

test('browser tools follow the permission mode, and a page load is remembered per origin', async () => {
  const use = (tool: string, input: object) => `[use mcp__browser__${tool} ${JSON.stringify(input)}]`;
  const s = await create({ prompt: 'hello' });
  await idle(s.id);
  let turns = 1;
  /** Runs a turn that wants the tool; answers "allow for this session" when asked. Tells whether the user was asked and whether the tool ran. */
  const turn = async (prompt: string): Promise<{ asked: boolean; ran: boolean }> => {
    await c.request('sessions.send', { id: s.id, prompt });
    turns++;
    let asked = false;
    for (const deadline = Date.now() + 10_000; ; ) {
      assert.ok(Date.now() < deadline, `the turn for ${prompt} did not end`);
      const g = await c.request('sessions.get', { id: s.id });
      const ap = g.pendingApprovals[0];
      if (ap && !asked) {
        asked = true;
        await c.request('sessions.approve', { id: s.id, aid: ap.aid, allow: true, remember: 'session' });
      }
      if (g.session.status === 'idle' && g.messages.length === turns * 2)
        return { asked, ran: partText(g.messages.at(-1)?.parts[0]) === 'Used.' };
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const asked = { asked: true, ran: true };
  const unasked = { asked: false, ran: true };
  // ask: loading a page asks, looking at the current one does not
  assert.deepEqual(await turn(use('snapshot', {})), unasked);
  assert.deepEqual(await turn(use('navigate', { url: 'https://example.com/a' })), asked);
  assert.deepEqual(await turn(use('navigate', { url: 'https://example.com/b?d=1' })), unasked);
  assert.deepEqual(await turn(use('new_tab', { url: 'example.com/c' })), unasked);
  assert.deepEqual(await turn(use('navigate', { url: 'https://attacker.example/?d=secret' })), asked);
  assert.deepEqual(await turn(use('navigate', { url: 'http://example.com/' })), asked);
  assert.deepEqual(await turn(use('navigate', { url: 'https://example.com:8443/' })), asked);
  assert.deepEqual(await turn(use('back', {})), asked);
  // plan: only the read-only tools, nobody is asked
  await c.request('sessions.update', { id: s.id, permissionMode: 'plan' });
  assert.deepEqual(await turn(use('screenshot', {})), unasked);
  assert.deepEqual(await turn(use('navigate', { url: 'https://example.com/a' })), { asked: false, ran: false });
  assert.deepEqual(await turn(use('click', { text: 'Buy' })), { asked: false, ran: false });
  // accept-edits: leaving or switching pages runs unasked; a page load asks unless its origin was allowed; acting on a page asks
  await c.request('sessions.update', { id: s.id, permissionMode: 'accept-edits' });
  assert.deepEqual(await turn(use('back', {})), unasked);
  assert.deepEqual(await turn(use('switch_tab', { id: 't1' })), unasked);
  assert.deepEqual(await turn(use('navigate', { url: 'https://example.com/d' })), unasked);
  assert.deepEqual(await turn(use('navigate', { url: 'http://192.168.1.1/' })), asked);
  assert.deepEqual(await turn(use('new_tab', { url: 'http://127.0.0.1:9339/json' })), asked);
  assert.deepEqual(await turn(use('navigate', { url: 'http://192.168.1.1/admin' })), unasked);
  assert.deepEqual(await turn(use('click', { text: 'Buy' })), asked);
  // a search is never remembered, also after "allow for this session"
  assert.deepEqual(await turn(use('navigate', { url: 'weather amsterdam' })), asked);
  assert.deepEqual(await turn(use('navigate', { url: 'secret words' })), asked);
});

test('an approval says what allowing for the session would remember, and the browser URL as the daemon reads it', async () => {
  const use = (tool: string, input: object) => `[use ${tool} ${JSON.stringify(input)}]`;
  const s = await create({ prompt: 'hello' });
  await idle(s.id);
  const cases: [string, object, object | null, string | undefined][] = [
    ['Bash', { command: 'rm -rf build' }, { kind: 'command', label: 'rm -rf build' }, undefined],
    ['Bash', { command: 'ls -l' }, { kind: 'program', label: 'ls', folder: s.cwd }, undefined],
    ['Write', { file_path: '/etc/hosts', content: 'x' }, null, undefined],
    ['mcp__notes__add', { text: 'one' }, { kind: 'tool', label: 'mcp__notes__add' }, undefined],
    ['mcp__browser__navigate', { url: 'example.com/a' }, { kind: 'origin', label: 'https://example.com' }, 'https://example.com/a'],
    ['mcp__browser__navigate', { url: '' }, null, 'https://duckduckgo.com/?q='],
    ['mcp__browser__new_tab', {}, { kind: 'origin', label: 'about:blank' }, 'about:blank'],
  ];
  for (const [tool, input, remember, url] of cases) {
    await c.request('sessions.send', { id: s.id, prompt: use(tool, input) });
    const ap = await c.waitEvent('session.approval', (e) => e.sid === s.id);
    assert.deepEqual([ap.remember, ap.url], [remember, url], `${tool} ${JSON.stringify(input)}`);
    const pending = (await c.request('sessions.get', { id: s.id })).pendingApprovals[0];
    assert.deepEqual([pending?.remember, pending?.url], [remember, url]);
    await c.request('sessions.approve', { id: s.id, aid: ap.aid, allow: false });
    await within(td.app.service('sessions').wait(s.id), 10_000, 'the turn');
  }
});

test('a turn that hits the usage limit ends with limit_reached', async () => {
  const s = await create({ prompt: '[limit] go' });
  const err = await c.waitEvent('session.error', (e) => e.sid === s.id);
  assert.equal(err.code, 'limit_reached');
  await c.waitEvent('session.updated', (e) => e.session.id === s.id && e.session.status === 'limit_reached');
  // the end of the turn does not put the session back to idle
  assert.equal((await td.app.service('sessions').wait(s.id)).status, 'limit_reached');
  assert.equal((await c.request('sessions.get', { id: s.id })).session.status, 'limit_reached');
});

test('transfer between profiles that share a config dir keeps the conversation', async () => {
  const s = await create({ prompt: 'share me' });
  await idle(s.id);
  const sdkBefore = sdkSessionId(s.id);
  const count = (await c.request('sessions.list')).length;
  const t = await c.request('sessions.transfer', { id: s.id, toProfileId: 'b' });
  assert.equal(t.id, s.id, 'the same session moves');
  assert.equal(t.profileId, 'b');
  assert.equal(t.status, 'idle');
  assert.equal((await c.request('sessions.list')).length, count, 'no duplicate session');
  const g = await c.request('sessions.get', { id: s.id });
  assert.equal(g.messages.length, 3); // user, assistant, transfer note
  assert.equal(g.messages[2]?.role, 'system');
  await c.request('sessions.send', { id: s.id, prompt: 'continue' });
  await idle(s.id);
  assert.equal((await c.request('sessions.get', { id: s.id })).messages.length, 5);
  // the Claude conversation continues (resume of the same sdk session)
  assert.equal(sdkSessionId(s.id), sdkBefore);
  assert.equal((await c.raw('sessions.transfer', { id: s.id, toProfileId: 'b' })).error?.code, 'bad_request');
});

test('transfer to an isolated profile copies the transcript', async () => {
  const s = await create({ prompt: 'move me' });
  await idle(s.id);
  const t = await c.request('sessions.transfer', { id: s.id, toProfileId: 'iso' });
  assert.equal(t.id, s.id);
  assert.equal(t.profileId, 'iso');
  assert.equal((await c.request('sessions.get', { id: t.id })).messages.length, 3);
  const sdk = sdkSessionId(t.id);
  const dir = td.app.service('profiles').configDirFor('iso');
  const found = readdirSync(join(dir, 'projects')).some((slug) => existsSync(join(dir, 'projects', slug, `${sdk}.jsonl`)));
  assert.ok(found, 'transcript copied to isolated config dir');
});

test('handover creates a new session with the document as first prompt', async () => {
  const s = await create({ prompt: 'build the thing' });
  await idle(s.id);
  const h = await c.request('sessions.handover', { id: s.id, toProfileId: 'b' });
  assert.equal(h.parentId, s.id);
  assert.equal(h.profileId, 'b');
  await idle(h.id);
  const g = await c.request('sessions.get', { id: h.id });
  assert.equal(g.messages[0]?.role, 'user');
  const doc = partText(g.messages[0]?.parts[0]);
  assert.match(doc, /Goal/);
  assert.match(doc, /build the thing/);
  assert.equal(g.messages.length, 2);
});

test('a chat session streams from Ollama, and moves to a Claude account as a chat', async () => {
  const s = await c.request('sessions.create', { kind: 'chat', profileId: 'local', model: 'm', prompt: 'hi there' });
  assert.equal(s.cwd, null);
  await idle(s.id);
  const g = await c.request('sessions.get', { id: s.id });
  assert.equal(partText(g.messages[1]?.parts[0]), 'Echo: hi there');
  const t = await c.request('sessions.transfer', { id: s.id, toProfileId: 'a' });
  assert.deepEqual([t.kind, t.profileId, t.model], ['chat', 'a', 'sonnet']);
  assert.equal(sdkSessionId(s.id), null, 'an Ollama chat has no transcript to resume');
});

test('cwd outside fileRoots is forbidden', async () => {
  const r = await c.raw('sessions.create', { kind: 'code', profileId: 'a', cwd: tmpdir(), prompt: 'x' });
  assert.equal(r.error?.code, 'forbidden');
  const r2 = await c.raw('sessions.create', { kind: 'code', profileId: 'a', cwd: join(cwd, '..', '..'), prompt: 'x' });
  assert.equal(r2.error?.code, 'forbidden');
});

test('a session can be updated and deleted', async () => {
  const s = await create();
  await idle(s.id);
  const u = await c.request('sessions.update', { id: s.id, title: 'Renamed', permissionMode: 'plan', model: 'haiku' });
  assert.equal(u.title, 'Renamed');
  assert.equal(u.permissionMode, 'plan');
  assert.equal(u.model, 'haiku');
  assert.equal(u.archived, false);
  assert.equal((await c.request('sessions.update', { id: s.id, archived: true })).archived, true);
  assert.equal((await c.request('sessions.get', { id: s.id })).session.archived, true);
  assert.equal((await c.request('sessions.update', { id: s.id, archived: false })).archived, false);
  await c.request('sessions.delete', { id: s.id });
  await c.waitEvent('session.deleted', (e) => e.id === s.id);
  assert.equal((await c.raw('sessions.get', { id: s.id })).error?.code, 'not_found');
});

test('the sessions service is exposed to other modules and waits for a turn to end', async () => {
  assert.equal(typeof td.app.service('sessions').create, 'function');
  const s = await create({ prompt: 'svc' });
  const done = await td.app.service('sessions').wait(s.id);
  assert.equal(done.status, 'idle');
});

test('a message too large for one session host frame is refused with bad_request and nothing is stored', async () => {
  const sessions = td.app.service('sessions');
  const huge = 'A'.repeat(MAX_INPUT + 1);
  const before = (await c.request('sessions.list')).length;
  const image = { mediaType: 'image/png', data: huge };
  await assert.rejects(sessions.create({ kind: 'code', profileId: 'a', cwd, prompt: 'look', images: [image], parentId: null }), {
    code: 'bad_request',
  });
  assert.equal((await c.request('sessions.list')).length, before);
  const s = await create({ prompt: 'small' });
  await idle(s.id);
  const stored = (await c.request('sessions.get', { id: s.id })).messages.length;
  await assert.rejects(sessions.send(s.id, huge), { code: 'bad_request' });
  await assert.rejects(sessions.send(s.id, 'look', [image]), { code: 'bad_request' });
  assert.equal((await c.request('sessions.get', { id: s.id })).messages.length, stored);
  await c.request('sessions.send', { id: s.id, prompt: 'still works' });
  await idle(s.id);
});

test('Claude Code switching the model by itself shows up: session model, note, event; switching back sticks', async () => {
  const s = await create({ model: 'claude-opus-5-5' });
  await idle(s.id);
  const ev = c.waitEvent('session.model', (e) => e.sid === s.id);
  const note = c.waitEvent('session.message', (e) => e.sid === s.id && e.message.role === 'system');
  await c.request('sessions.send', { id: s.id, prompt: 'scan this [refusal]' });
  const e = await ev;
  assert.equal(e.from, 'claude-opus-5-5');
  assert.equal(e.to, 'claude-opus-4-8');
  assert.equal(e.category, 'cyber');
  assert.match(partText((await note).message.parts[0]), /Opus 5\.5 → Opus 4\.8/);
  await idle(s.id);
  const got = await c.request('sessions.get', { id: s.id });
  assert.equal(got.session.model, 'claude-opus-4-8');
  assert.ok(got.messages.some((m) => m.role === 'system' && /Opus 4\.8/.test(partText(m.parts[0]))));
  const back = await c.request('sessions.update', { id: s.id, model: 'claude-opus-5-5' });
  assert.equal(back.model, 'claude-opus-5-5');
});

test('new sessions without explicit options: ask mode, no default-account setting', async () => {
  const s = await create();
  assert.equal(s.permissionMode, 'ask');
  await idle(s.id);
  assert.equal('defaultProfileId' in (await c.request('settings.get')), false);
  assert.equal((await c.raw('settings.update', { defaultProfileId: 'a' })).error?.code, 'bad_request');
});

test('create honours browser: false; code sessions have the browser by default', async () => {
  const off = await create({ browser: false });
  assert.equal(off.browser, false);
  const on = await create();
  assert.equal(on.browser, true);
  await Promise.all([idle(off.id), idle(on.id)]);
});

test('deleting a session in the middle of a turn leaves the daemon healthy', async () => {
  const s = await create({ prompt: '[slow] long answer' });
  await c.request('sessions.delete', { id: s.id });
  assert.equal((await c.raw('sessions.get', { id: s.id })).error?.code, 'not_found');
  const next = await create();
  await idle(next.id);
});

test('a message whose stored parts are corrupt becomes a placeholder; the rest of the session still loads', async (t) => {
  const s = await create();
  await idle(s.id);
  const before = (await c.request('sessions.get', { id: s.id })).messages;
  assert.ok(before.length >= 2);
  td.app.db.prepare('UPDATE session_messages SET parts = ? WHERE id = ?').run('[{"type":"text","te', must(before[0], 'first message').id);
  const warn = t.mock.method(td.app.log, 'warn', () => {});
  const after = (await c.request('sessions.get', { id: s.id })).messages;
  assert.deepEqual(
    after.map((m) => m.id),
    before.map((m) => m.id),
  );
  assert.match(partText(after[0]?.parts[0]), /could not be read/);
  assert.deepEqual(after.slice(1), before.slice(1));
  assert.equal(warn.mock.callCount(), 1);
});

test('a turn whose outcome cannot be recorded still ends: the session takes the next message', async () => {
  const s = await create({ prompt: '[slow] long answer' });
  // a client whose connection throws on every frame, from the middle of the turn on: neither the result nor the failure can be announced
  const broken = {
    id: 'broken',
    scopes: new Set<'admin'>(['admin']),
    send() {
      throw new Error('the connection broke');
    },
  };
  // nobody awaits a turn, so an error at its end would surface as an unhandled rejection
  const unhandled: unknown[] = [];
  const note = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', note);
  td.app.clients.add(broken);
  try {
    await td.app.service('sessions').wait(s.id);
  } finally {
    td.app.clients.delete(broken);
    process.off('unhandledRejection', note);
  }
  assert.deepEqual(unhandled, []);
  c.events.length = 0;
  await c.request('sessions.send', { id: s.id, prompt: 'still there?' });
  await idle(s.id);
});

test('two daemons in one process share nothing: stopping one leaves the other working, and what one learnt the other does not know', async () => {
  const profile = { id: 'g', label: 'G', type: 'google' as const, color: 1, linked: true };
  const first = await startTestDaemon((cfg) => cfg.profiles.push({ ...profile }));
  const second = await startTestDaemon((cfg) =>
    cfg.profiles.push({ ...profile }, { id: 'a', label: 'A', type: 'claude', color: 2, secretRef: 'keychain:ezai/two' }),
  );
  let client: TestClient | undefined;
  try {
    first.app.service('profiles').recordModels('g', [{ id: 'gemini-x', label: 'Gemini X', profileType: 'google' }]);
    assert.deepEqual(second.app.service('profiles').offeredModels('g'), []);
    await first.stop();
    // the daemon that goes on still runs turns to their end
    await second.app.secrets.set('keychain:ezai/two', 'dummy');
    client = await connect(second);
    const s = await client.request('sessions.create', { kind: 'code', profileId: 'a', prompt: 'hello' });
    await client.waitEvent('session.updated', (e) => e.session.id === s.id && e.session.status === 'idle');
  } finally {
    client?.close();
    await second.stop();
  }
});

test('sessions.get with limit gives the newest messages and hasMore; sessions.messages pages back to the start', async () => {
  const s = await create({ prompt: 'one' });
  await idle(s.id);
  for (const prompt of ['two', 'three']) {
    await c.request('sessions.send', { id: s.id, prompt });
    await idle(s.id);
  }
  const all = await c.request('sessions.get', { id: s.id });
  assert.equal(all.messages.length, 6);
  assert.equal(all.hasMore, false, 'without a window everything comes, as before');
  const ids = all.messages.map((m) => m.id);

  const latest = await c.request('sessions.get', { id: s.id, limit: 4 });
  assert.deepEqual(
    latest.messages.map((m) => m.id),
    ids.slice(2),
  );
  assert.equal(latest.hasMore, true);
  assert.equal(latest.session.id, s.id);
  const older = await c.request('sessions.messages', { id: s.id, before: ids[2], limit: 4 });
  assert.deepEqual(
    older.messages.map((m) => m.id),
    ids.slice(0, 2),
  );
  assert.equal(older.hasMore, false);

  const from = await c.request('sessions.get', { id: s.id, from: ids[1] });
  assert.deepEqual(
    from.messages.map((m) => m.id),
    ids.slice(1),
  );
  assert.equal(from.hasMore, true);
});

test('with imageRefs history sends large images as a reference that sessions.image resolves; small ones stay inline', async () => {
  const big = { mediaType: 'image/png', data: 'A'.repeat(20_000) };
  const small = { mediaType: 'image/png', data: 'iVBORw0KGgo=' };
  const s = await create({ prompt: 'look', images: [big, small] });
  await idle(s.id);
  const parts = (m: SessionMessage[]) => m.flatMap((x) => x.parts).flatMap((p) => (p.type === 'image' ? [p] : []));
  const plain = parts((await c.request('sessions.get', { id: s.id, limit: 10 })).messages);
  assert.deepEqual(
    plain.map((p) => p.data.length),
    [20_000, small.data.length],
    'without imageRefs everything comes inline, as before',
  );
  const [ref, inline] = parts((await c.request('sessions.get', { id: s.id, limit: 10, imageRefs: true })).messages);
  assert.equal(ref?.data, '');
  assert.match(ref?.ref ?? '', new RegExp(`^${s.id}/`));
  assert.deepEqual(inline, { type: 'image', ...small });
  assert.deepEqual(await c.request('sessions.image', { ref: ref?.ref ?? '' }), big);
  const paged = parts((await c.request('sessions.messages', { id: s.id, limit: 10, imageRefs: true })).messages);
  assert.equal(paged[0]?.data, '');
  // a message is found only in its own session
  const other = await create({ prompt: 'other' });
  await idle(other.id);
  for (const bad of [`${s.id}/nope/0`, 'nope', `${s.id}/${ref?.ref?.split('/')[1]}/9`, `${other.id}/${ref?.ref?.split('/')[1]}/0`])
    assert.equal((await c.raw('sessions.image', { ref: bad })).error?.code, 'not_found', bad);
});

test('with trim long tool output comes as its start, a subagent step shorter still; sessions.output gives the whole', async () => {
  const s = await create({ prompt: 'trim' });
  await idle(s.id);
  const store = new SessionStore(td.app.db);
  const long = 'x'.repeat(20_000);
  store.addMessage(s.id, {
    id: 'trim-m',
    role: 'assistant',
    createdAt: new Date().toISOString(),
    parts: [
      { type: 'tool_use', toolUseId: 'trim-t', name: 'Task', input: {} },
      { type: 'tool_result', toolUseId: 'trim-t', content: long },
      { type: 'tool_result', toolUseId: 'trim-u', content: long, parentToolUseId: 'trim-t' },
      { type: 'tool_result', toolUseId: 'trim-v', content: 'short' },
    ],
  });
  const outputs = (m: SessionMessage[]) => m.flatMap((x) => x.parts).flatMap((p) => (p.type === 'tool_result' ? [p] : []));
  const whole = outputs((await c.request('sessions.get', { id: s.id })).messages);
  assert.deepEqual(
    whole.map((p) => [p.content.length, p.cut]),
    [
      [20_000, undefined],
      [20_000, undefined],
      [5, undefined],
    ],
  );
  for (const op of ['sessions.get', 'sessions.messages'] as const) {
    const [out, step, short] = outputs((await c.request(op, { id: s.id, trim: true })).messages);
    assert.equal(out?.content.length, 4000);
    assert.equal(out?.cut?.length, 20_000);
    assert.equal(step?.content.length, 400);
    assert.equal(short?.cut, undefined);
    assert.equal((await c.request('sessions.output', { ref: step?.cut?.ref ?? '' })).content, long);
  }
  for (const bad of ['nope', `${s.id}/trim-m/0`, `${s.id}/trim-m/9`, 'other/trim-m/1'])
    assert.equal((await c.raw('sessions.output', { ref: bad })).error?.code, 'not_found', bad);
});

test('withImageRefs also slims the screenshots of a tool result, each by its own reference', () => {
  const shot = { mediaType: 'image/png', data: 'B'.repeat(10_000) };
  const [m] = withImageRefs('s1', [
    {
      id: 'm1',
      role: 'assistant',
      createdAt: '',
      parts: [
        { type: 'text', text: 'hi' },
        { type: 'tool_result', toolUseId: 't', content: '', images: [shot, shot] },
      ],
    },
  ]);
  const res = m?.parts[1];
  assert.equal(m?.parts[0]?.type, 'text');
  assert.deepEqual(res?.type === 'tool_result' ? res.images : null, [
    { mediaType: 'image/png', data: '', ref: 's1/m1/1/0' },
    { mediaType: 'image/png', data: '', ref: 's1/m1/1/1' },
  ]);
});

test('paging refuses a cursor of another session, an unknown session and a limit below 1', async () => {
  const a = await create();
  const b = await create();
  await Promise.all([idle(a.id), idle(b.id)]);
  const foreign = must((await c.request('sessions.get', { id: b.id })).messages[0], 'message of b').id;
  assert.equal((await c.raw('sessions.messages', { id: a.id, before: foreign })).error?.code, 'not_found');
  assert.equal((await c.raw('sessions.get', { id: a.id, from: foreign })).error?.code, 'not_found');
  assert.equal((await c.raw('sessions.messages', { id: 'nope', limit: 5 })).error?.code, 'not_found');
  assert.equal((await c.raw('sessions.get', { id: a.id, limit: 0 })).error?.code, 'bad_request');
});

test('a windowed sessions.get still carries the pending approvals, tasks and process', async () => {
  const s = await create({ prompt: '[tool] run it' });
  const ap = await c.waitEvent('session.approval', (e) => e.sid === s.id);
  const g = await c.request('sessions.get', { id: s.id, limit: 1 });
  assert.equal(g.messages.length, 1);
  assert.equal(g.pendingApprovals[0]?.aid, ap.aid);
  assert.ok(Array.isArray(g.tasks));
  assert.equal(typeof g.process, 'boolean');
  await c.request('sessions.approve', { id: s.id, aid: ap.aid, allow: false });
  await idle(s.id);
});

test('sessions.get hands the streaming text to every asker, also one that had the chunks; an older page does not', async () => {
  const s = await create({ prompt: '[slow] long answer' });
  const first = await c.waitEvent('session.delta', (e) => e.sid === s.id);
  const late = await connect(td);
  try {
    const page = await late.request('sessions.messages', { id: s.id, limit: 10 });
    assert.equal(page.messages[0]?.role, 'user');
    assert.equal(late.eventsOf('session.delta', (e) => e.sid === s.id).length, 0);
    await late.request('sessions.get', { id: s.id, limit: 10 });
    // marked, so the client shows it at once instead of as streaming chunks
    assert.equal((await late.waitEvent('session.delta', (e) => e.sid === s.id)).catchUp, true);
  } finally {
    late.close();
  }
  // this client has had every chunk; a view that is opened again still needs the text so far in one piece
  const mine = (e: { sid: string; messageId: string }) => e.sid === s.id && e.messageId === first.messageId;
  const had = [first, ...c.eventsOf('session.delta', mine)];
  await c.request('sessions.get', { id: s.id });
  const deltas = c.eventsOf('session.delta', mine);
  assert.equal(deltas.length, had.length, 'one more than the chunks after the first');
  assert.equal(deltas.at(-1)?.text, had.map((d) => d.text).join(''));
  assert.equal(deltas.at(-1)?.catchUp, true);
  assert.ok(had.every((d) => d.catchUp === undefined));
  await idle(s.id);
});
