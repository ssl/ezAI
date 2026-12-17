// session-data.js and event-feed.js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEventFeed } from '../../web/components/session/event-feed.js';
import { createSessionData } from '../../web/components/session/session-data.js';
import { fakeClient, limitWindow, loadTranslations, profile, session } from './helpers.js';

await loadTranslations('en');

const PROFILES = [
  profile({ id: 'p1', type: 'claude' }),
  profile({ id: 'p2', type: 'claude', hasSecret: false }),
  profile({ id: 'p3', type: 'ollama', hasSecret: false }),
];

test('session data: remembers the status before the last change', () => {
  assert.equal(createSessionData(() => PROFILES).session, null);
  const data = createSessionData(() => PROFILES);
  data.setSession(session({ status: 'limit_reached' }));
  assert.equal(data.prevStatus, 'limit_reached'); // the first one has no earlier status: its own counts
  data.setSession(session({ status: 'running' }));
  assert.equal(data.prevStatus, 'limit_reached');
  data.setSession(session({ status: 'idle' }));
  assert.equal(data.prevStatus, 'running');
  assert.equal(data.session?.status, 'idle');
});

test('session data: running, Claude and the other usable accounts follow from the session and the accounts of now', () => {
  let profiles = PROFILES;
  const data = createSessionData(() => profiles);
  assert.equal(data.running(), false);
  assert.equal(data.isClaude(), false);
  data.setSession(session({ status: 'waiting_approval' }));
  assert.equal(data.running(), true);
  assert.equal(data.isClaude(), true);
  assert.deepEqual(
    data.otherUsable().map((p) => p.id),
    ['p3'],
  );
  data.setSession(session({ kind: 'chat' }));
  assert.equal(data.isClaude(), false);
  assert.equal(data.running(), false);
  // the accounts are read each time, not kept
  profiles = [...PROFILES, profile({ id: 'p4' })];
  assert.deepEqual(
    data.otherUsable().map((p) => p.id),
    ['p3', 'p4'],
  );
  assert.equal(data.profileOf('p4')?.id, 'p4');
});

test('session data: limits per account, replaced one account at a time', () => {
  const data = createSessionData(() => PROFILES);
  data.setSession(session());
  assert.equal(data.ownWindows(), undefined);
  assert.equal(data.limitTitle(), '');
  data.setLimits([
    { profileId: 'p1', windows: [limitWindow({ utilization: 0.4 })] },
    { profileId: 'p3', windows: [] },
  ]);
  assert.equal(data.ownWindows()?.[0]?.utilization, 0.4);
  assert.match(data.limitTitle(), /40%/);
  data.setLimitsOf({ profileId: 'p1', windows: [limitWindow({ utilization: 0.9 })] });
  assert.equal(data.limitMap().get('p1')?.[0]?.utilization, 0.9);
  assert.deepEqual([...data.limitMap().keys()].sort(), ['p1', 'p3']);
});

test('session data: usage adds up and starts over; commands depend on the kind of session', () => {
  const data = createSessionData(() => PROFILES);
  data.addUsage({ inputTokens: 10, outputTokens: 5, costUsd: 0.5 });
  data.addUsage({ inputTokens: 1 });
  assert.deepEqual(data.usage, { in: 11, out: 5, cost: 0.5 });
  data.resetUsage();
  assert.deepEqual(data.usage, { in: 0, out: 0, cost: 0 });

  data.setCustomCommands([{ name: 'deploy', description: 'Ship it', kind: 'command' }]);
  data.setSession(session({ kind: 'chat' }));
  assert.equal(
    data.commands().some((c) => c.name === 'deploy'),
    false,
  );
  data.setSession(session());
  assert.equal(data.commands().find((c) => c.name === 'deploy')?.description, 'Ship it');
});

/** A client whose events the test sends itself; `listeners()` says how many handlers are attached. */
function emittingClient() {
  /** @type {Map<string, Set<(e: never) => void>>} */
  const handlers = new Map();
  /**
   * @param {string} name
   * @param {(e: never) => void} fn
   */
  const on = (name, fn) => {
    const set = handlers.get(name) ?? new Set();
    handlers.set(name, set.add(fn));
    return () => {
      set.delete(fn);
    };
  };
  return {
    client: fakeClient({ on }),
    /**
     * @template {keyof ClientEvents} K
     * @param {K} name
     * @param {ClientEvents[K]} e
     */
    emit(name, e) {
      const set = /** @type {Set<(e: ClientEvents[K]) => void> | undefined} */ (handlers.get(name));
      for (const fn of set ?? []) fn(e);
    },
    listeners: () => [...handlers.values()].reduce((n, set) => n + set.size, 0),
  };
}

/** Records the events a feed passes on, as `name:detail`. */
function recordingFeed(id = 's1') {
  const { client, emit, listeners } = emittingClient();
  /** @type {string[]} */
  const seen = [];
  const skip = () => {};
  const feed = createEventFeed(client, id, {
    'session.updated': (e) => seen.push(`updated:${e.session.status}`),
    'session.process': (e) => seen.push(`process:${e.alive}`),
    'session.message': skip,
    'session.compacting': skip,
    'session.delta': skip,
    'session.tool': skip,
    'session.approval': skip,
    'session.usage': skip,
    'session.error': skip,
    'session.history': skip,
    'session.task': skip,
    'session.goal': skip,
  });
  return { feed, emit, listeners, seen };
}

test('event feed: holds events until the history is on screen, then replays them in order', () => {
  const { feed, emit, seen } = recordingFeed();
  emit('session.updated', { session: session({ status: 'running' }) });
  emit('session.process', { sid: 's1', alive: true });
  assert.deepEqual(seen, []);
  feed.release();
  assert.deepEqual(seen, ['updated:running', 'process:true']);
  emit('session.updated', { session: session({ status: 'idle' }) });
  assert.deepEqual(seen, ['updated:running', 'process:true', 'updated:idle']);
});

test('event feed: a reload drops what waited for the old history', () => {
  const { feed, emit, seen } = recordingFeed();
  emit('session.updated', { session: session({ status: 'running' }) });
  feed.hold();
  emit('session.updated', { session: session({ status: 'idle' }) });
  feed.release();
  assert.deepEqual(seen, ['updated:idle']);
  feed.hold();
  feed.release();
  assert.deepEqual(seen, ['updated:idle']); // nothing is replayed twice
});

test('event feed: events of another session are dropped; after dispose nothing is attached', () => {
  const { feed, emit, listeners, seen } = recordingFeed();
  feed.release();
  emit('session.updated', { session: session({ id: 'other', status: 'running' }) });
  emit('session.process', { sid: 'other', alive: true });
  assert.deepEqual(seen, []);
  assert.equal(listeners(), 12);
  feed.dispose();
  assert.equal(listeners(), 0);
});
