import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { UsageRow } from '../../protocol/index.ts';
import { connect, type RequestError, startTestDaemon, type TestClient, type TestDaemon } from './helpers.ts';

let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon();
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

const emit = (sid: string, profileId: string, model: string, i: number, o: number, cr = 0, cw = 0) =>
  td.app.bus.emit('session.usage', { sid, profileId, model, inputTokens: i, outputTokens: o, cacheReadTokens: cr, cacheWriteTokens: cw });
const byKey = (rows: UsageRow[]) => Object.fromEntries(rows.map((r) => [r.key, r]));

test('summary groups usage by profile, model and session', async () => {
  emit('s1', 'a', 'sonnet', 10, 5, 1, 2);
  emit('s1', 'a', 'sonnet', 20, 10);
  emit('s2', 'b', 'opus', 100, 50);
  const p = byKey(await c.request('usage.summary', { groupBy: 'profile' }));
  assert.deepEqual(p.a, { key: 'a', inputTokens: 30, outputTokens: 15, cacheReadTokens: 1, cacheWriteTokens: 2, turns: 2 });
  assert.equal(p.b?.inputTokens, 100);
  assert.equal(p.b?.turns, 1);
  const m = await c.request('usage.summary', { groupBy: 'model' });
  assert.deepEqual(
    m.map((r) => r.key),
    ['opus', 'sonnet'],
  ); // ordered by total tokens
  const s = byKey(await c.request('usage.summary', { groupBy: 'session' }));
  assert.equal(s.s1?.turns, 2);
});

test('summary groups by day and honours the date filters', async () => {
  td.app.db
    .prepare('INSERT INTO usage (id, at, session_id, profile_id, model, input, output) VALUES (?,?,?,?,?,?,?)')
    .run('old1', '2020-01-02T10:00:00.000Z', 'sx', 'z', 'm', 7, 3);
  td.app.db
    .prepare('INSERT INTO usage (id, at, session_id, profile_id, model, input, output) VALUES (?,?,?,?,?,?,?)')
    .run('old2', '2020-01-03T10:00:00.000Z', 'sx', 'z', 'm', 1, 1);
  const all = await c.request('usage.summary', { groupBy: 'day' });
  assert.equal(all[0]?.key, '2020-01-02');
  assert.equal(all[1]?.key, '2020-01-03');
  const only = await c.request('usage.summary', { groupBy: 'day', from: '2020-01-03T00:00:00Z', to: '2020-01-04T00:00:00Z' });
  assert.deepEqual(
    only.map((r) => r.key),
    ['2020-01-03'],
  );
  const recent = await c.request('usage.summary', { groupBy: 'profile', from: '2021-01-01T00:00:00Z' });
  assert.ok(!recent.some((r) => r.key === 'z'));
  const none = await c.request('usage.summary', { groupBy: 'profile', to: '2019-01-01T00:00:00Z' });
  assert.deepEqual(none, []);
});

test("days are cut at the client's midnight when it sends its UTC offset", async () => {
  const insert = td.app.db.prepare('INSERT INTO usage (id, at, session_id, profile_id, model, input, output) VALUES (?,?,?,?,?,?,?)');
  // the first is 03:00 on 8 December at UTC+7, the second 21:00 on 7 December at UTC-5
  insert.run('tz1', '2021-12-07T20:00:00.000Z', 'st', 'tz', 'm', 1, 1);
  insert.run('tz2', '2021-12-08T02:00:00.000Z', 'st', 'tz', 'm', 1, 1);
  const days = async (tzOffset?: number) =>
    (
      await c.request('usage.summary', {
        groupBy: 'day',
        from: '2021-12-07T00:00:00Z',
        to: '2021-12-09T00:00:00Z',
        ...(tzOffset === undefined ? {} : { tzOffset }),
      })
    ).map((r) => [r.key, r.turns]);
  assert.deepEqual(await days(), [
    ['2021-12-07', 1],
    ['2021-12-08', 1],
  ]);
  assert.deepEqual(await days(7 * 60), [['2021-12-08', 2]]);
  assert.deepEqual(await days(-5 * 60), [['2021-12-07', 2]]);
  await assert.rejects(c.request('usage.summary', { groupBy: 'day', tzOffset: 24 * 60 }), (e: RequestError) => e.code === 'bad_request');
});

test('summary rejects an unknown groupBy', async () => {
  await assert.rejects(c.request('usage.summary', { groupBy: 'nope' }), (e: RequestError) => e.code === 'bad_request');
});

test('system.stats reports processor and memory of this machine', async () => {
  const s = await c.request('system.stats');
  assert.ok(s.cpu >= 0 && s.cpu <= 1);
  assert.ok(s.cores >= 1);
  assert.ok(s.memTotal > 0 && s.memUsed > 0 && s.memUsed <= s.memTotal);
  assert.ok(s.daemonRss > 0);
  assert.equal(typeof s.host, 'string');
});
