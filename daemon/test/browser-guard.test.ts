// The side browser's navigation guard: no request for a page of an origin the session has not allowed, also from windows a page opens.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { httpOrigin } from '../src/sessions/browser-tools.ts';
import {
  type Body,
  type BrowserBench,
  html,
  inTime,
  redirectingSites,
  resultText,
  serve,
  settler,
  guardSetup as setupGuard,
  sleep,
  startBrowserBench,
  type TestContext,
  until,
} from './browser-bench.ts';
import { useFakeEngines } from './helpers.ts';

useFakeEngines();
let b: BrowserBench;
let td: BrowserBench['td'];
let c: BrowserBench['c'];
before(async () => {
  b = await startBrowserBench();
  ({ td, c } = b);
});
after(() => b.stop());
const guardSetup = (t: TestContext, ids: string[], pages: (other: string) => Record<string, Body>) => setupGuard(b, t, ids, pages);

test('a tab never sends a request for a page of an origin the session has not allowed', { timeout: 120_000 }, async (t) => {
  const { hits, other, site } = await redirectingSites(t);
  const at = new Date().toISOString();
  const insert = td.app.db.prepare(
    "INSERT INTO sessions (id, kind, profile_id, model, title, status, permission_mode, created_at, updated_at) VALUES (?, 'code', 'p', 'm', 't', 'idle', ?, ?, ?)",
  );
  insert.run('r1', 'ask', at, at);
  insert.run('r2', 'bypass', at, at);
  insert.run('r4', 'ask', at, at);
  const svc = td.app.service('browser');
  t.after(async () => {
    for (const sid of ['r1', 'r2', 'r4']) await svc.close(sid);
    // the tab events of these sessions are not for the tests after this one
    for (let i = c.events.length - 1; i >= 0; i--) {
      const e = c.events[i];
      if (e && 'sid' in e && typeof e.sid === 'string' && /^r[124]$/.test(e.sid)) c.events.splice(i, 1);
    }
  });
  const stoppedNote = new RegExp(`tried to go on to ${other}, which this session has not allowed`);
  const callAndSettle = settler(svc);

  for (const path of ['/302', '/script', '/meta', '/later']) {
    // the tool call ends as soon as the page load is stopped, not when the page that was loading times out
    const { all } = await inTime(callAndSettle('r1', 'navigate', { url: `${site}${path}` }), 10_000, path);
    assert.match(all, /\[error\]/, path);
    assert.match(all, stoppedNote, path);
    assert.doesNotMatch(all, /Other site/, path);
    assert.notEqual(httpOrigin((await svc.currentPage('r1')).url()), other, path);
  }
  const opened = await callAndSettle('r1', 'new_tab', { url: `${site}/302` });
  assert.match(opened.all, stoppedNote);
  // the new tab stays open on the blank page it started with
  assert.deepEqual(
    svc.tabList('r1').map((x) => x.id),
    ['h1', 'h2'],
  );
  // a link the agent clicks, in the same tab or in a new window, is held to the same rule
  await svc.callTool('r1', 'navigate', { url: `${site}/link` });
  for (const name of ['out', 'out new']) {
    const { all } = await callAndSettle('r1', 'click', { role: 'link', name });
    assert.match(all, stoppedNote, name);
  }
  assert.deepEqual(hits, []);
  // a link on the same site is followed, and the page it opens is held to the rule as well
  assert.match((await callAndSettle('r1', 'click', { role: 'link', name: 'in' })).all, stoppedNote);
  assert.deepEqual(hits, []);

  // pictures, scripts and other parts of a page are not page loads and stay allowed
  assert.match(resultText(await svc.callTool('r1', 'navigate', { url: `${site}/pic` })), /Site/);
  await svc.callTool('r1', 'wait', { ms: 300 });
  assert.deepEqual(hits, ['/pic']);
  hits.length = 0;

  // the origin that was asked for is no redirect
  assert.match(resultText(await svc.callTool('r1', 'navigate', { url: `${other}/direct` })), /Other site/);
  // once the session allows the other origin, a redirect there is kept
  td.app.db
    .prepare('INSERT INTO session_allow_rules (session_id, tool, scope) VALUES (?, ?, ?)')
    .run('r4', 'mcp__browser__navigate', other);
  for (const path of ['/302', '/meta']) {
    const { all } = await callAndSettle('r4', 'navigate', { url: `${site}${path}` });
    assert.doesNotMatch(all, /\[error\]/, path);
    assert.match(all, /Other site/, path);
  }
  // in bypass nothing is asked, so nothing is stopped either
  for (const path of ['/302', '/meta']) assert.match((await callAndSettle('r2', 'navigate', { url: `${site}${path}` })).all, /Other site/);
  await svc.callTool('r2', 'navigate', { url: `${site}/link` });
  assert.doesNotMatch((await callAndSettle('r2', 'click', { role: 'link', name: 'out new' })).all, /\[error\]/);
  assert.match(hits.join(' '), /\/link\?d=secret-new/);
  hits.length = 0;
});

test('a window a page opens and moves on later is held to the rules of the session that opened it, and nothing hangs', {
  timeout: 90_000,
}, async (t) => {
  const { svc, site, hits, siteHits, stoppedNote } = await guardSetup(t, ['w1', 'w2'], (other) => ({
    '/open-other': `<h1>Site</h1><script>const w = window.open(); setTimeout(() => { w.location = '${other}/popup?d=secret' }, 300)</script>`,
    '/open-same': "<h1>Site</h1><script>const w = window.open(); setTimeout(() => { w.location = '/popup-ok' }, 300)</script>",
  }));
  await inTime(svc.callTool('w1', 'navigate', { url: `${site}/open-other` }), 15_000, 'navigate');
  await sleep(1000);
  const next = await inTime(svc.callTool('w1', 'snapshot', {}), 10_000, 'the next tool call');
  assert.match(resultText(next), stoppedNote);
  assert.deepEqual(hits, []);
  const opened = await inTime(svc.callTool('w1', 'new_tab', { url: `${site}/ok` }), 10_000, 'new_tab after the popup');
  assert.match(resultText(opened), /Site OK/);
  assert.ok(!opened.isError);
  // the new tab is a page of its own, not the window the first page still holds
  assert.equal(await (await svc.currentPage('w1')).evaluate(() => window.opener === null), true);
  const first = await inTime(svc.callTool('w2', 'navigate', { url: `${site}/ok` }), 10_000, "another session's first tool call");
  assert.match(resultText(first), /Site OK/);
  assert.equal(await (await svc.currentPage('w2')).evaluate(() => window.opener === null), true);
  assert.deepEqual(hits, []);

  await svc.callTool('w2', 'navigate', { url: `${site}/open-same` });
  await sleep(1000);
  assert.ok(siteHits.includes('/popup-ok'), siteHits.join(' '));
  assert.doesNotMatch(resultText(await svc.callTool('w2', 'snapshot', {})), /tried to go on/);
});

test('a window whose tab is closed stays held to the rules until it is closed with the tab', { timeout: 60_000 }, async (t) => {
  const { svc, site, hits } = await guardSetup(t, ['c1'], (other) => ({
    '/orphan': `<h1>Site</h1><script>const w = window.open(); w.document.write("<script>setTimeout(() => { location = '${other}/orphan' }, 1500)<\\/script>"); w.document.close()</script>`,
  }));
  await svc.callTool('c1', 'navigate', { url: `${site}/ok` });
  const ctx = (await svc.currentPage('c1')).context();
  const popup = ctx.waitForEvent('page');
  await svc.callTool('c1', 'navigate', { url: `${site}/orphan` });
  const win = await popup;
  assert.match(resultText(await svc.callTool('c1', 'close_tab', {})), /^Closed h1\./);
  // before its page moves on, so it is closed with the tab, not as a stopped window
  await until(() => win.isClosed(), 1_000, 'the window closed with its tab');
  await sleep(2000);
  assert.deepEqual(hits, []);
});

test("a window stays bound to its session after the window that opened it is gone, and closes with the session's tabs", {
  timeout: 60_000,
}, async (t) => {
  const { svc, site, other, hits, stoppedNote } = await guardSetup(t, ['c2'], (other) => ({
    '/opens': "<h1>Site</h1><script>window.open('/middle'); window.open('/kept')</script>",
    '/middle': `<h1>Middle</h1><script>const w = window.open(); w.document.write("<script>setTimeout(() => { location = '${other}/grandchild' }, 1000)<\\/script>"); w.document.close(); setTimeout(() => window.close(), 200)</script>`,
  }));
  await svc.callTool('c2', 'navigate', { url: `${site}/ok` });
  const ctx = (await svc.currentPage('c2')).context();
  const kept = ctx.waitForEvent('page', (p) => p.url().endsWith('/kept'));
  await svc.callTool('c2', 'navigate', { url: `${site}/opens` });
  const win = await kept;
  await sleep(1800);
  assert.match(resultText(await svc.callTool('c2', 'snapshot', {})), stoppedNote);
  assert.deepEqual(hits, []);
  // a window that shows a page stays on it when it is stopped
  await win.evaluate((to) => {
    location.href = to;
  }, `${other}/kept`);
  assert.match(resultText(await svc.callTool('c2', 'wait', { ms: 500 })), stoppedNote);
  assert.equal(win.isClosed(), false);
  assert.deepEqual(hits, []);
  await svc.close('c2');
  await until(() => win.isClosed(), 5_000, 'the window closed with the session');
});

test('a window may load the origin of the page that opened it, which grants the tab nothing', { timeout: 60_000 }, async (t) => {
  const third: string[] = [];
  const thirdSite = await serve(t, (req, res) => {
    third.push(req.url ?? '');
    html(res, '<h1>Third</h1>');
  });
  const { svc, site } = await guardSetup(t, ['b1'], () => ({
    '/back': `<h1>Site</h1><script>setTimeout(() => { location = '${thirdSite}/again' }, 300)</script>`,
  }));
  td.app.db
    .prepare('INSERT INTO session_allow_rules (session_id, tool, scope) VALUES (?, ?, ?)')
    .run('b1', 'mcp__browser__navigate', thirdSite);
  await svc.callTool('b1', 'navigate', { url: `${site}/ok` });
  const page = await svc.currentPage('b1');
  await page.evaluate((to) => {
    location.href = to;
  }, `${thirdSite}/hop`);
  await page.waitForURL(`${thirdSite}/hop`);
  td.app.db.prepare('DELETE FROM session_allow_rules WHERE session_id = ?').run('b1');
  const popup = page.waitForEvent('popup');
  await page.evaluate(() => void window.open('/window'));
  await until(() => third.includes('/window'), 5_000, 'the window loading');
  assert.doesNotMatch(resultText(await svc.callTool('b1', 'snapshot', {})), /tried to go on/);
  // once the window shows a page of another origin, the origin of its opener is no longer its own
  const win = await popup;
  await win.evaluate((to) => {
    location.href = to;
  }, `${site}/ok`);
  await win.waitForURL(`${site}/ok`);
  await win.evaluate((to) => {
    location.href = to;
  }, `${thirdSite}/from-window`);
  assert.match(resultText(await svc.callTool('b1', 'wait', { ms: 500 })), new RegExp(`tried to go on to ${thirdSite},`));
  assert.ok(!third.includes('/from-window'), third.join(' '));
  await svc.callTool('b1', 'navigate', { url: `${site}/back` });
  assert.match(resultText(await svc.callTool('b1', 'wait', { ms: 1000 })), new RegExp(`tried to go on to ${thirdSite},`));
  assert.ok(!third.includes('/again'), third.join(' '));
});

test('a page that moved on by itself between two tool calls is reported as a note and does not fail the next call', {
  timeout: 60_000,
}, async (t) => {
  const { svc, site, hits, stoppedNote } = await guardSetup(t, ['n1'], (other) => ({
    '/later': `<h1>Site</h1><script>setTimeout(() => { location = '${other}/later' }, 300)</script>`,
  }));
  await svc.callTool('n1', 'navigate', { url: `${site}/later` });
  await sleep(1000);
  const next = await svc.callTool('n1', 'navigate', { url: `${site}/ok` });
  assert.ok(!next.isError, resultText(next));
  assert.match(resultText(next), /^Since your last browser tool call a page tried to go on to/);
  assert.match(resultText(next), stoppedNote);
  assert.doesNotMatch(resultText(next), /Navigate to that address yourself/);
  assert.match(resultText(next), /Site OK/);
  assert.deepEqual(hits, []);
});

test('a wait for text ends as soon as the page it waits on is stopped', { timeout: 60_000 }, async (t) => {
  const { svc, site, hits, stoppedNote } = await guardSetup(t, ['wt1'], (other) => ({
    '/leave': `<h1>Site</h1><script>setTimeout(() => { location = '${other}/later' }, 300)</script>`,
  }));
  await svc.callTool('wt1', 'navigate', { url: `${site}/leave` });
  const started = Date.now();
  const waited = await svc.callTool('wt1', 'wait', { text: 'never shown' });
  assert.ok(Date.now() - started < 10_000, 'the wait ended early');
  assert.match(resultText(waited), stoppedNote);
  assert.deepEqual(hits, []);
});

test('a blocked window is reported only to the session whose page opened it', { timeout: 60_000 }, async (t) => {
  const { svc, site, hits, stoppedNote } = await guardSetup(t, ['o1', 'o2'], (other) => ({
    '/open-later': `<h1>Site</h1><script>setTimeout(() => { window.open('${other}/popup?d=secret') }, 500)</script>`,
  }));
  await svc.callTool('o2', 'navigate', { url: `${site}/ok` });
  const popup = (await svc.currentPage('o1')).waitForEvent('popup');
  await svc.callTool('o1', 'navigate', { url: `${site}/open-later` });
  const busy = await svc.callTool('o2', 'wait', { ms: 1500 });
  assert.doesNotMatch(resultText(busy), /tried to go on/);
  assert.ok(!busy.isError);
  assert.match(resultText(await svc.callTool('o1', 'snapshot', {})), stoppedNote);
  assert.deepEqual(hits, []);
  // the blank window the stopped load left is closed
  const win = await popup;
  await until(() => win.isClosed(), 5_000, 'the blank window closed');
});
