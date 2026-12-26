import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import { openDb } from '../src/core/db.ts';
import { isAllowed } from '../src/modules/sessions/allow-rules.ts';
import { type SessionRow, SessionStore } from '../src/sessions/store.ts';

const newStore = (file = ':memory:') => new SessionStore(openDb(file), () => {});

function session(id: string): SessionRow {
  const t = new Date().toISOString();
  return {
    id,
    kind: 'code',
    profileId: 'p',
    model: 'm',
    cwd: null,
    title: id,
    status: 'idle',
    permissionMode: 'ask',
    createdAt: t,
    updatedAt: t,
    parentId: null,
    transferredFrom: null,
    background: false,
    sdkSessionId: null,
    effort: 'default',
    browser: false,
    context: null,
  };
}
const message = (id: string, role: SessionMessage['role']): SessionMessage => ({
  id,
  role,
  parts: [{ type: 'text', text: id }],
  createdAt: new Date().toISOString(),
});
const ids = (store: SessionStore) => store.list().map((s) => s.id);

test('tx commits what the callback wrote and returns its value', () => {
  const store = newStore();
  const out = store.tx(() => {
    store.insert(session('a'));
    store.addMessage('a', message('m1', 'user'));
    return 7;
  });
  assert.equal(out, 7);
  assert.deepEqual(ids(store), ['a']);
  assert.equal(store.messages('a').length, 1);
});

test('tx rolls everything back when the callback throws, and the store stays usable', () => {
  const store = newStore();
  store.insert(session('a'));
  assert.throws(
    () =>
      store.tx(() => {
        store.insert(session('b'));
        store.patch('a', { title: 'changed' });
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.deepEqual(ids(store), ['a']);
  assert.equal(store.get('a')?.title, 'a');
  store.tx(() => store.insert(session('c')));
  assert.deepEqual(ids(store).sort(), ['a', 'c']);
});

test('a nested tx joins the outer one: it commits with it and its failure undoes all of it', () => {
  const store = newStore();
  store.tx(() => {
    store.insert(session('a'));
    store.tx(() => store.insert(session('b')));
  });
  assert.deepEqual(ids(store).sort(), ['a', 'b']);

  assert.throws(
    () =>
      store.tx(() => {
        store.insert(session('c'));
        store.tx(() => {
          store.insert(session('d'));
          throw new Error('inner');
        });
      }),
    /inner/,
  );
  assert.deepEqual(ids(store).sort(), ['a', 'b']);
});

test('tx refuses an async callback and keeps nothing of it', () => {
  const store = newStore();
  assert.throws(
    () =>
      store.tx(async () => {
        store.insert(session('a'));
      }),
    /synchronous/,
  );
  assert.deepEqual(ids(store), []);
  store.tx(() => store.insert(session('b'))); // no transaction was left open
  assert.deepEqual(ids(store), ['b']);
});

test('tx takes the write lock at once: a second connection cannot write until it ends', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ezai-store-'));
  try {
    const file = join(dir, 'ezai.db');
    const store = newStore(file);
    const other = openDb(file);
    other.exec('PRAGMA busy_timeout = 0');
    store.tx(() => {
      assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/);
    });
    other.exec('BEGIN IMMEDIATE; COMMIT');
    other.close();
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('allow rules are per session and tool, survive reopening the database and go with the session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ezai-store-'));
  try {
    const file = join(dir, 'ezai.db');
    let store = newStore(file);
    store.insert(session('a'));
    store.insert(session('b'));
    assert.deepEqual(store.allowRules('a', 'Bash'), []);
    store.allowRule('a', 'Bash', '^git status');
    store.allowRule('a', 'Bash', '^git status'); // asking twice is fine
    store.allowRule('a', 'Bash', '=ls');
    assert.deepEqual(store.allowRules('a', 'Bash').sort(), ['=ls', '^git status']);
    assert.deepEqual(store.allowRules('a', 'Write'), []);
    assert.deepEqual(store.allowRules('b', 'Bash'), []);
    store.db.close();

    store = newStore(file);
    assert.equal(store.allowRules('a', 'Bash').length, 2);
    store.delete('a');
    store.insert(session('a'));
    assert.deepEqual(store.allowRules('a', 'Bash'), []);
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rule with the empty scope covers a tool remembered by name, never a shell or file tool', () => {
  const store = newStore();
  store.insert(session('a'));
  for (const tool of ['Bash', 'Edit', 'WebFetch']) store.allowRule('a', tool, '');
  const bash = { tool: 'Bash', input: { command: 'rm -rf ~' } };
  const edit = { tool: 'Edit', input: { file_path: '/proj/a.txt' } };
  assert.equal(isAllowed(store.allowRules('a', 'Bash'), bash, '/proj'), false);
  assert.equal(isAllowed(store.allowRules('a', 'Edit'), edit, '/proj'), false);
  assert.equal(isAllowed(store.allowRules('a', 'WebFetch'), { tool: 'WebFetch', input: { url: 'https://example.com' } }, '/proj'), true);
});

test('lastMessage is the newest message of the session', () => {
  const store = newStore();
  store.insert(session('a'));
  store.insert(session('b'));
  assert.equal(store.lastMessage('a'), null);
  store.addMessage('a', message('m1', 'user'));
  store.addMessage('a', message('m2', 'assistant'));
  store.addMessage('b', message('m3', 'user'));
  assert.deepEqual({ ...store.lastMessage('a') }, { id: 'm2', role: 'assistant' });
  assert.deepEqual({ ...store.lastMessage('b') }, { id: 'm3', role: 'user' });
});

test('a stored value this version does not know is read as the careful default, not passed on as if it were valid', () => {
  const db = openDb(':memory:');
  const store = new SessionStore(db, () => {});
  store.insert(session('s'));
  db.prepare("UPDATE sessions SET kind = 'voice', status = 'paused', permission_mode = 'yolo', effort = 'extreme' WHERE id = 's'").run();
  const got = store.get('s');
  assert.deepEqual([got?.kind, got?.status, got?.permissionMode, got?.effort], ['code', 'idle', 'ask', 'default']);
});

/** A store with session `a` holding messages m0..m(n-1), and session `b` with one of its own. */
function paged(n: number) {
  const store = newStore();
  store.insert(session('a'));
  store.insert(session('b'));
  for (let i = 0; i < n; i++) {
    store.addMessage('a', message(`m${i}`, i % 2 ? 'assistant' : 'user'));
    if (i === 2) store.addMessage('b', message('other', 'user')); // interleaved rows of another session do not count
  }
  return store;
}
const pageIds = (page: { messages: SessionMessage[] } | null) => page?.messages.map((m) => m.id);

test('messagePage gives the newest messages oldest first and pages back with before until there is nothing older', () => {
  const store = paged(7);
  const last = store.messagePage('a', { limit: 3 });
  assert.deepEqual(pageIds(last), ['m4', 'm5', 'm6']);
  assert.equal(last?.hasMore, true);
  const middle = store.messagePage('a', { limit: 3, before: 'm4' });
  assert.deepEqual(pageIds(middle), ['m1', 'm2', 'm3']);
  assert.equal(middle?.hasMore, true);
  const first = store.messagePage('a', { limit: 3, before: 'm1' });
  assert.deepEqual(pageIds(first), ['m0']);
  assert.equal(first?.hasMore, false);
  const none = store.messagePage('a', { limit: 3, before: 'm0' });
  assert.deepEqual(pageIds(none), []);
  assert.equal(none?.hasMore, false);
});

test('messagePage boundaries: a page that ends exactly at the start, no limit, an empty session', () => {
  const store = paged(6);
  const exact = store.messagePage('a', { limit: 3, before: 'm3' });
  assert.deepEqual(pageIds(exact), ['m0', 'm1', 'm2']);
  assert.equal(exact?.hasMore, false);
  const all = store.messagePage('a', {});
  assert.deepEqual(pageIds(all), ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
  assert.equal(all?.hasMore, false);
  assert.deepEqual(store.messagePage('a', { limit: 50 })?.hasMore, false);
  store.insert(session('empty'));
  assert.deepEqual(store.messagePage('empty', { limit: 3 }), { messages: [], hasMore: false });
});

test('messagePage from a message on gives that one and everything after, with hasMore for what lies before it', () => {
  const store = paged(6);
  const from = store.messagePage('a', { from: 'm2' });
  assert.deepEqual(pageIds(from), ['m2', 'm3', 'm4', 'm5']);
  assert.equal(from?.hasMore, true);
  assert.equal(store.messagePage('a', { from: 'm0' })?.hasMore, false);
});

test('messages added while paging back land after the window and do not shift the cursor', () => {
  const store = paged(6);
  const latest = store.messagePage('a', { limit: 2 });
  assert.deepEqual(pageIds(latest), ['m4', 'm5']);
  store.addMessage('a', message('m6', 'user'));
  store.appendParts('m3', [{ type: 'text', text: 'more' }]);
  const older = store.messagePage('a', { limit: 2, before: 'm4' });
  assert.deepEqual(pageIds(older), ['m2', 'm3']);
  assert.equal(older?.messages[1]?.parts.length, 2, 'a page shows the parts appended to its messages since');
  assert.deepEqual(pageIds(store.messagePage('a', { from: 'm4' })), ['m4', 'm5', 'm6']);
});

test('parts added later are kept in order behind the message, go with it, and leave its row alone', () => {
  const store = paged(2);
  const row = () => store.db.prepare('SELECT parts FROM session_messages WHERE id = ?').get('m1')?.parts;
  const was = row();
  const words = (id: string) => store.message('a', id)?.parts.flatMap((p) => (p.type === 'text' ? [p.text] : []));
  const first = words('m1') ?? [];
  store.appendParts('m1', [{ type: 'text', text: 'one' }]);
  store.appendParts('m1', [
    { type: 'text', text: 'two' },
    { type: 'text', text: 'three' },
  ]);
  store.appendParts('gone', [{ type: 'text', text: 'nowhere' }]);
  assert.deepEqual(words('m1'), [...first, 'one', 'two', 'three']);
  assert.equal(row(), was);
  store.db.prepare('DELETE FROM session_messages WHERE id = ?').run('m1');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM session_parts').get()?.n, 0);
});

test('messageOfTool finds the message of a call, also one that came with later parts or before a restart, in its own session only', () => {
  const store = paged(3);
  const call = (toolUseId: string) => ({ type: 'tool_use' as const, toolUseId, name: 'Task', input: {} });
  store.addMessage('a', { ...message('t', 'assistant'), parts: [call('t1')] });
  store.appendParts('t', [call('t2')]);
  for (const s of [store, new SessionStore(store.db, () => {})]) {
    assert.equal(s.messageOfTool('a', 't1'), 't');
    assert.equal(s.messageOfTool('a', 't2'), 't');
    assert.equal(s.messageOfTool('a', 't'), null, 'part of an id is no match');
    assert.equal(s.messageOfTool('elsewhere', 't1'), null);
  }
});

test('a cursor that names no message of the session gives null', () => {
  const store = paged(3);
  assert.equal(store.messagePage('a', { before: 'nope' }), null);
  assert.equal(store.messagePage('a', { before: 'other' }), null);
  assert.equal(store.messagePage('a', { from: 'other' }), null);
});

test('every query of a page goes through an index, none scans or sorts the table', () => {
  const store = paged(3);
  const db = store.db;
  const seen: { sql: string; args: unknown[] }[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    const st = prepare(sql);
    const all = st.all.bind(st);
    const get = st.get.bind(st);
    st.all = (...args: never[]) => {
      seen.push({ sql, args });
      return all(...args);
    };
    st.get = (...args: never[]) => {
      seen.push({ sql, args });
      return get(...args);
    };
    return st;
  };
  store.messagePage('a', { limit: 2, before: 'm2' });
  db.prepare = prepare;
  assert.ok(seen.length >= 3);
  for (const { sql, args } of seen) {
    const plan = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as { detail: string }[]).map((r) => r.detail).join('; ');
    // by session (or message id) first: a search on rowid alone would walk the rows of every session
    assert.match(plan, /USING (COVERING )?INDEX \S+ \((session_id|message_id|id)=\?/, `${sql}: ${plan}`);
    assert.doesNotMatch(plan, /TEMP B-TREE|\bSCAN\b/, `${sql}: ${plan}`);
  }
});

test('forgetEngine: code sessions of the account lose their conversation id and context, and keep their place', () => {
  const store = newStore();
  const old = '2026-01-01T00:00:00.000Z';
  const ctx = { used: 10, window: 100 };
  store.insert({ ...session('code'), sdkSessionId: 'thread-1', context: ctx, updatedAt: old });
  store.insert({ ...session('fresh'), updatedAt: old });
  store.insert({ ...session('chat'), kind: 'chat', sdkSessionId: 'chat-1', context: ctx });
  store.insert({ ...session('other'), profileId: 'q', sdkSessionId: 'thread-2' });
  assert.deepEqual(store.forgetEngine('p'), ['code']);
  assert.deepEqual([store.get('code')?.sdkSessionId, store.get('code')?.context, store.get('code')?.updatedAt], [null, null, old]);
  assert.equal(store.get('chat')?.sdkSessionId, 'chat-1');
  assert.equal(store.get('other')?.sdkSessionId, 'thread-2');
});
