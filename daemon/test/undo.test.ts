// sessions.undoTo: taking a conversation back to an earlier user message, in ezAI's history and in Claude Code's transcript.
import assert from 'node:assert/strict';
import { appendFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { SessionDetail, SessionInfo } from '../../protocol/index.ts';
import { connect, must, partText, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines({ chat: true });

let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/undo' });
  });
  await td.app.secrets.set('keychain:ezai/undo', 'dummy');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

async function settled(t: TestClient, sid: string): Promise<SessionDetail> {
  for (let i = 0; i < 500; i++) {
    const g = await t.request('sessions.get', { id: sid });
    if (g.session.status !== 'running') return g;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`session ${sid} kept running`);
}
/** A session that has had a turn for each prompt. */
async function session(prompts: string[], extra: object = {}, t = c): Promise<SessionInfo> {
  const [first = 'hello', ...rest] = prompts;
  const s = await t.request('sessions.create', { kind: 'code', profileId: 'a', prompt: first, ...extra });
  await settled(t, s.id);
  for (const prompt of rest) {
    await t.request('sessions.send', { id: s.id, prompt });
    await settled(t, s.id);
  }
  return s;
}
const send = async (sid: string, prompt: string, t = c) => {
  await t.request('sessions.send', { id: sid, prompt });
  return settled(t, sid);
};
const texts = (g: SessionDetail) => g.messages.map((m) => `${m.role}:${partText(m.parts[0])}`);
const userIds = (g: SessionDetail) => g.messages.filter((m) => m.role === 'user').map((m) => m.id);
const lastReply = (g: SessionDetail) => partText(g.messages.filter((m) => m.role === 'assistant').at(-1)?.parts[0]);
const sdkId = (sid: string) => String(must(td.app.db.prepare('SELECT sdk_session_id AS v FROM sessions WHERE id=?').get(sid), 'row').v);
const forks = (sid: string) =>
  Number(must(td.app.db.prepare('SELECT count(*) AS n FROM session_forks WHERE session_id=?').get(sid), 'n').n);

type Entry = { type: string; uuid: string; parentUuid: string | null };
function transcriptFile(home: string, sdk: string): string {
  const root = join(home, 'claude', 'projects');
  for (const slug of readdirSync(root)) if (readdirSync(join(root, slug)).includes(`${sdk}.jsonl`)) return join(root, slug, `${sdk}.jsonl`);
  throw new Error(`no transcript ${sdk}`);
}
const transcript = (sdk: string, home = td.home): Entry[] =>
  readFileSync(transcriptFile(home, sdk), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
/** The fake's `[fork]` answer. */
const forkOf = (g: SessionDetail) => JSON.parse(lastReply(g).replace(/^Fork: /, ''));
const reasonOf = async (params: object) => {
  const r = await c.raw('sessions.undoTo', params);
  return { code: r.error?.code, reason: (r.error?.details as { reason?: string } | undefined)?.reason };
};

test('undoing the last message: history and Claude Code forget the turn, the text comes back, the next turn forks', async () => {
  const s = await session(['one', 'two', 'three']);
  const before = await c.request('sessions.get', { id: s.id });
  const [, second, third] = userIds(before);
  const history = c.waitEvent('session.history', (e) => e.sid === s.id);
  const res = await c.request('sessions.undoTo', { id: s.id, messageId: third });
  assert.equal(res.text, 'three');
  assert.deepEqual(res.images, []);
  assert.equal((await history).from, third);
  const after = await c.request('sessions.get', { id: s.id });
  assert.deepEqual(texts(after), ['user:one', 'assistant:Echo: one', 'user:two', 'assistant:Echo: two']);

  // the fork point is the last entry of the turn that stays; one turn goes, so Claude Code checks that
  const chain = transcript(sdkId(s.id));
  const keptEnd = must(
    chain.find((e) => e.parentUuid === second),
    'reply to two',
  );
  const g = await send(s.id, 'which fork [fork]');
  assert.deepEqual(forkOf(g), { at: keptEnd.uuid, dropsTurn: third });
  const newest = must(
    transcript(sdkId(s.id)).findLast((e) => e.type === 'user'),
    'new prompt',
  );
  assert.equal(newest.parentUuid, keptEnd.uuid);
  // taken: later turns resume as usual
  assert.equal(forks(s.id), 0);
  assert.equal(forkOf(await send(s.id, 'again [fork]')), null);
});

test('going back several turns forks at the turn before them; the dropped range is checked by ezAI, not by Claude Code', async () => {
  const s = await session(['one', 'two', 'three']);
  const [first, second] = userIds(await c.request('sessions.get', { id: s.id }));
  const res = await c.request('sessions.undoTo', { id: s.id, messageId: second });
  assert.equal(res.text, 'two');
  assert.deepEqual(texts(await c.request('sessions.get', { id: s.id })), ['user:one', 'assistant:Echo: one']);
  const keptEnd = must(
    transcript(sdkId(s.id)).find((e) => e.parentUuid === first),
    'reply to one',
  );
  assert.deepEqual(forkOf(await send(s.id, '[fork]')), { at: keptEnd.uuid });
});

test('going back to the first message starts a new Claude Code conversation', async () => {
  const s = await session(['one', 'two']);
  const old = sdkId(s.id);
  const [first] = userIds(await c.request('sessions.get', { id: s.id }));
  // its process has the conversation in memory
  const closed = c.waitEvent('session.process', (e) => e.sid === s.id && !e.alive);
  assert.equal((await c.request('sessions.undoTo', { id: s.id, messageId: first })).text, 'one');
  await closed;
  assert.equal((await c.request('sessions.get', { id: s.id })).messages.length, 0);
  assert.equal(forks(s.id), 0);
  const g = await send(s.id, 'fresh [fork]');
  assert.equal(forkOf(g), null);
  assert.notEqual(sdkId(s.id), old);
});

test('undoing the turn in which Claude Code switched the model drops the note and restores the model', async () => {
  const s = await session(['first'], { model: 'claude-opus-5-5' });
  const g = await send(s.id, 'scan this [refusal]');
  assert.equal(g.session.model, 'claude-opus-4-8');
  const note = must(
    g.messages.find((m) => m.switch),
    'switch note',
  );
  assert.deepEqual(note.switch, { from: 'claude-opus-5-5', to: 'claude-opus-4-8' });
  // the note stands for the turn it is in
  const res = await c.request('sessions.undoTo', { id: s.id, messageId: note.id });
  assert.equal(res.text, 'scan this [refusal]');
  assert.equal(res.session.model, 'claude-opus-5-5');
  const after = await c.request('sessions.get', { id: s.id });
  assert.equal(after.session.model, 'claude-opus-5-5');
  assert.deepEqual(texts(after), ['user:first', 'assistant:Echo: first']);
});

test('a model picked by hand after the switch stays', async () => {
  const s = await session(['first'], { model: 'claude-opus-5-5' });
  await send(s.id, 'scan this [refusal]');
  await c.request('sessions.update', { id: s.id, model: 'sonnet' });
  const res = await c.request('sessions.undoTo', { id: s.id });
  assert.equal(res.text, 'scan this [refusal]');
  assert.equal(res.session.model, 'sonnet');
});

test('when Claude Code refuses the fork, the messages come back before the new one and the next turn resumes plainly', async () => {
  const s = await session(['one', 'two']);
  const before = await c.request('sessions.get', { id: s.id });
  await c.request('sessions.undoTo', { id: s.id });
  const err = c.waitEvent('session.error', (e) => e.sid === s.id);
  const back = c.waitEvent('session.history', (e) => e.sid === s.id && e.from === undefined);
  const g = await send(s.id, 'then this [reject-resume]');
  assert.equal((await err).code, 'conflict');
  assert.match((await err).message, /Resume rejected/);
  await back;
  assert.equal(g.session.status, 'error');
  assert.deepEqual(
    g.messages.map((m) => m.id),
    [...before.messages.map((m) => m.id), must(g.messages.at(-1), 'new').id],
  );
  assert.equal(partText(g.messages.at(-1)?.parts[0]), 'then this [reject-resume]');
  assert.equal(forks(s.id), 0);
  assert.equal(forkOf(await send(s.id, '[fork]')), null);
});

test('going back twice before sending keeps what the first undo took out, in order, for a refusal', async () => {
  const s = await session(['one', 'two', 'three']);
  const before = await c.request('sessions.get', { id: s.id });
  const [, second] = userIds(before);
  await c.request('sessions.undoTo', { id: s.id });
  await c.request('sessions.undoTo', { id: s.id, messageId: second });
  assert.equal((await c.request('sessions.get', { id: s.id })).messages.length, 2);
  assert.deepEqual(forkOf(await send(s.id, '[fork]')).dropsTurn, undefined);
  // a refusal is only possible with dropsTurn; the stash is what the store restores, checked directly
  const s2 = await session(['one', 'two', 'three']);
  const all = (await c.request('sessions.get', { id: s2.id })).messages.map((m) => m.id);
  await c.request('sessions.undoTo', { id: s2.id });
  await c.request('sessions.undoTo', { id: s2.id, messageId: all[2] });
  const { SessionStore } = await import('../src/sessions/store.ts');
  const store = new SessionStore(td.app.db);
  assert.deepEqual(
    must(store.fork(s2.id), 'fork').undone.map((m) => m.id),
    all.slice(2),
  );
  assert.ok(store.restoreFork(s2.id));
  assert.deepEqual(
    store.messages(s2.id).map((m) => m.id),
    all,
  );
});

test('refused cleanly: running, unknown message, foreign turns in the transcript, no transcript, an engine that cannot', async () => {
  const running = await c.request('sessions.create', { kind: 'code', profileId: 'a', prompt: '[long] busy' });
  await c.waitEvent('session.delta', (e) => e.sid === running.id);
  assert.deepEqual(await reasonOf({ id: running.id }), { code: 'conflict', reason: 'running' });
  await c.request('sessions.interrupt', { id: running.id });
  await settled(c, running.id);
  assert.equal((await reasonOf({ id: running.id, messageId: 'nope' })).code, 'not_found');
  assert.equal((await reasonOf({ id: 'nope' })).code, 'not_found');

  // something in Claude Code's conversation after the message that this chat never showed: nothing is dropped
  const s = await session(['one', 'two']);
  const before = await c.request('sessions.get', { id: s.id });
  const file = transcriptFile(td.home, sdkId(s.id));
  const leaf = must(transcript(sdkId(s.id)).at(-1), 'leaf').uuid;
  appendFileSync(
    file,
    `${JSON.stringify({ type: 'user', uuid: 'queued-1', parentUuid: leaf, message: { role: 'user', content: 'typed elsewhere' } })}\n`,
  );
  assert.deepEqual(await reasonOf({ id: s.id }), { code: 'conflict', reason: 'unknown_turn' });
  assert.deepEqual(await c.request('sessions.get', { id: s.id }), before);
  rmSync(file);
  assert.deepEqual(await reasonOf({ id: s.id }), { code: 'conflict', reason: 'no_transcript' });
  assert.deepEqual((await c.request('sessions.get', { id: s.id })).messages, before.messages);

  // an engine with a conversation of its own that cannot be taken back
  const chat = await c.request('sessions.create', { kind: 'chat', profileId: 'local', model: 'llama3', prompt: 'hi' });
  await settled(c, chat.id);
  td.app.db.prepare("UPDATE sessions SET sdk_session_id = 'thread-1' WHERE id = ?").run(chat.id);
  assert.deepEqual(await reasonOf({ id: chat.id }), { code: 'bad_request', reason: 'unsupported' });
});

test('a chat that keeps only ezAI history is cut; a Claude chat forks like a code session; images come back', async () => {
  const chat = await c.request('sessions.create', { kind: 'chat', profileId: 'local', model: 'llama3', prompt: 'hi' });
  await settled(c, chat.id);
  await send(chat.id, 'more');
  assert.equal((await c.request('sessions.undoTo', { id: chat.id })).text, 'more');
  assert.deepEqual(texts(await c.request('sessions.get', { id: chat.id })), ['user:hi', 'assistant:Echo: hi']);

  const image = { mediaType: 'image/png', data: 'iVBORw0KGgo=' };
  const claudeChat = await c.request('sessions.create', { kind: 'chat', profileId: 'a', prompt: 'hi' });
  await settled(c, claudeChat.id);
  await c.request('sessions.send', { id: claudeChat.id, prompt: 'look', images: [image] });
  await settled(c, claudeChat.id);
  const res = await c.request('sessions.undoTo', { id: claudeChat.id });
  assert.equal(res.text, 'look');
  assert.deepEqual(res.images, [image]);
  assert.ok(forkOf(await send(claudeChat.id, '[fork]')).dropsTurn);
});

test('a session host gets the fork with the turn', async () => {
  const t = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'h', label: 'H', type: 'claude', color: 1, secretRef: 'keychain:ezai/undo-h' });
    },
    { sessionHosts: true },
  );
  await t.app.secrets.set('keychain:ezai/undo-h', 'dummy');
  const cc = await connect(t);
  try {
    const s = await session(['one', 'two'], { profileId: 'h' }, cc);
    const [, second] = userIds(await cc.request('sessions.get', { id: s.id }));
    await cc.request('sessions.undoTo', { id: s.id });
    const g = await send(s.id, '[fork]', cc);
    assert.equal(forkOf(g).dropsTurn, second);
  } finally {
    cc.close();
    await t.stop();
  }
});

test('planFork reads the chain like Claude Code writes it: own lines and tool results are no turns, a compaction stops it', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { planFork } = await import('../src/sessions/claude-fork.ts');
  const { tempDir } = await import('./helpers.ts');
  const dir = tempDir('fork');
  mkdirSync(join(dir, 'projects', '-p'), { recursive: true });
  const write = (entries: object[]) =>
    writeFileSync(join(dir, 'projects', '-p', 'sdk.jsonl'), `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const user = (uuid: string, parentUuid: string | null, content: unknown, more: object = {}) => ({
    type: 'user',
    uuid,
    parentUuid,
    message: { role: 'user', content },
    ...more,
  });
  const reply = (uuid: string, parentUuid: string) => ({ type: 'assistant', uuid, parentUuid, message: { content: [] } });
  const base = [
    user('p1', null, 'one'),
    reply('a1', 'p1'),
    { type: 'system', uuid: 's1', parentUuid: 'a1', subtype: 'turn_duration' },
    user('p2', 's1', [{ type: 'text', text: 'two' }]),
    reply('a2', 'p2'),
    user('r2', 'a2', [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }]),
    user('i2', 'r2', [{ type: 'text', text: '[Request interrupted by user]' }]),
    user('m2', 'i2', 'caveat', { isMeta: true }),
    { type: 'assistant', uuid: 'side', parentUuid: 'p2', isSidechain: true, message: { content: [] } },
  ];
  write(base);
  assert.deepEqual(planFork(dir, 'sdk', 'p2', new Set(['p2'])), { at: 's1', dropsTurn: 'p2' });
  assert.deepEqual(planFork(dir, 'sdk', 'p1', new Set(['p1', 'p2'])), { at: null, dropsTurn: null });
  assert.throws(() => planFork(dir, 'sdk', 'p1', new Set(['p1'])), { code: 'conflict', details: { reason: 'unknown_turn' } });
  assert.throws(() => planFork(dir, 'sdk', 'a2', new Set(['a2'])), { details: { reason: 'not_in_transcript' } });
  // a background task's report is a prompt Claude Code made: it goes with the rest, but Claude Code's one-turn check would refuse it
  write([
    ...base,
    user('n1', 'm2', '<task-notification>\n<task-id>t1</task-id>', { origin: { kind: 'task-notification' } }),
    reply('an', 'n1'),
  ]);
  assert.deepEqual(planFork(dir, 'sdk', 'p2', new Set(['p2'])), { at: 's1', dropsTurn: null });
  // a message typed into the running turn and queued by Claude Code
  write([...base, { type: 'attachment', uuid: 'q1', parentUuid: 'm2', attachment: { type: 'queued_command', prompt: 'x' } }]);
  assert.throws(() => planFork(dir, 'sdk', 'p2', new Set(['p2'])), { details: { reason: 'unknown_turn' } });
  // compacted after the message: the chain from the newest entry no longer reaches it
  write([
    ...base,
    { type: 'system', uuid: 'cb', parentUuid: null, subtype: 'compact_boundary', logicalParentUuid: 'm2' },
    user('p3', 'cb', 'three'),
  ]);
  assert.throws(() => planFork(dir, 'sdk', 'p2', new Set(['p2', 'p3'])), { details: { reason: 'not_on_chain' } });
  assert.deepEqual(planFork(dir, 'sdk', 'p3', new Set(['p3'])), { at: 'cb', dropsTurn: 'p3' });
  assert.throws(() => planFork(dir, 'sdk-gone', 'p3', new Set()), { details: { reason: 'no_transcript' } });
});
