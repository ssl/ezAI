// The side browser's navigation guard against pages that reach another origin by themselves: speculation rules, pages taken off, frames.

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
  speculating,
  startBrowserBench,
  type TestContext,
  targetOf,
  until,
} from './browser-bench.ts';
import { useFakeEngines } from './helpers.ts';

useFakeEngines();
let b: BrowserBench;
let td: BrowserBench['td'];
let c: BrowserBench['c'];
let chrome: BrowserBench['chrome'];
let CDP_PORT = 0;
before(async () => {
  b = await startBrowserBench();
  ({ td, c, chrome, cdpPort: CDP_PORT } = b);
});
after(() => b.stop());
const guardSetup = (t: TestContext, ids: string[], pages: (other: string) => Record<string, Body>) => setupGuard(b, t, ids, pages);

test('speculation rules load no page of another origin ahead, and the tab never shows one', { timeout: 90_000 }, async (t) => {
  const { svc, site, other, hits, stoppedNote } = await guardSetup(t, ['p1'], (o) => speculating(o, 1500));
  for (const path of ['/prefetch', '/prerender', '/header']) {
    assert.match(resultText(await svc.callTool('p1', 'navigate', { url: `${site}${path}` })), /Site/, path);
    const later = await svc.callTool('p1', 'wait', { ms: 2500 });
    assert.match(resultText(later), stoppedNote, path);
    assert.doesNotMatch(resultText(later), /Other site/, path);
    assert.notEqual(httpOrigin((await svc.currentPage('p1')).url()), other, path);
    assert.deepEqual(hits, [], path);
  }
});

test('a page that shows another origin without a request the guard saw is taken off it', { timeout: 60_000 }, async (t) => {
  // the test moves the page on once the page ahead was asked for: a timer in the page could fire before its load event, which then never comes
  const { site, other, hits } = await guardSetup(t, [], () => ({}));
  // a browser of its own, where preloading is on, to reach what a preloaded page does
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await (await browser.newContext()).newPage();
  const fakeApp = { services: { sessions: { pageAllowed: () => false } } } as unknown as typeof td.app;
  const guard = (await import('../src/modules/browser/guard.ts')).createNavigationGuard(fakeApp);
  const tab = { id: 'h1', desktop: false, page };
  // the rules go in once the page has loaded: Chromium now and then leaves a page ahead unused when the page's own rules come in while it commits
  const goOn = async (p: typeof page, kind: string, path: string) => {
    await p.waitForLoadState('load');
    await p.evaluate(
      ({ k, url }) => {
        const rules = document.createElement('script');
        rules.type = 'speculationrules';
        rules.textContent = JSON.stringify({ [k]: [{ source: 'list', urls: [url] }] });
        document.head.append(rules);
      },
      { k: kind, url: `${other}${path}` },
    );
    await until(() => hits.length > 0, 10_000, `${path}: the page ahead asked for`);
    await p.evaluate((to) => {
      location.href = to;
    }, `${other}${path}`);
  };
  for (const [kind, ahead] of [
    ['prefetch', '/prefetched'],
    ['prerender', '/prerendered'],
  ] as const) {
    hits.length = 0;
    await guard.hold('x', tab, async () => {
      guard.grant(page, site);
      await page.goto(`${site}/ok`);
    });
    await goOn(page, kind, ahead);
    await until(() => page.url() === 'about:blank', 10_000, `${kind}: the tab taken off the page`);
    assert.deepEqual(guard.takeStopped('x'), { held: [], left: [other] }, kind);
  }
  // a window the page opens is closed instead
  hits.length = 0;
  const popup = page.waitForEvent('popup');
  await guard.hold('x', tab, async () => {
    await page.goto(`${site}/ok`);
    await page.evaluate(() => void window.open('/ok'));
  });
  const win = await popup;
  await goOn(win, 'prefetch', '/prefetched');
  await until(() => win.isClosed(), 10_000, 'the window closed');
  assert.deepEqual(guard.takeStopped('x'), { held: [], left: [other] });
});

test('a page load the guard let through is not taken off when the rule that allowed it goes before the page arrives', {
  timeout: 60_000,
}, async (t) => {
  let respond = () => {};
  const asked = new Promise<void>((resolve) => {
    respond = resolve;
  });
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const third = await serve(t, (req, res) => {
    if (req.url !== '/slow') return html(res, '<h1>Third</h1>');
    respond();
    void held.then(() => html(res, '<h1>Third slow</h1>'));
  });
  const { svc, site } = await guardSetup(t, ['l1'], () => ({}));
  td.app.db
    .prepare('INSERT INTO session_allow_rules (session_id, tool, scope) VALUES (?, ?, ?)')
    .run('l1', 'mcp__browser__navigate', third);
  await svc.callTool('l1', 'navigate', { url: `${site}/ok` });
  const page = await svc.currentPage('l1');
  await page.evaluate((to) => {
    location.href = to;
  }, `${third}/slow`);
  await asked;
  td.app.db.prepare('DELETE FROM session_allow_rules WHERE session_id = ?').run('l1');
  release();
  const r = await svc.callTool('l1', 'wait', { text: 'Third slow' });
  assert.ok(!r.isError, resultText(r));
  assert.equal(page.url(), `${third}/slow`);
});

test('a desktop view that shows another origin without a request the guard saw, while a tool runs on it, is taken off it', {
  timeout: 60_000,
}, async (t) => {
  const { svc, site, other } = await guardSetup(t, ['d1'], (o) => speculating(o, 1000));
  t.after(() => c.request('browser.unbind', { id: 'd1' }));
  const view = await chrome.newPage();
  await c.request('browser.bind', { id: 'd1', tabId: 'v1', targetId: await targetOf(view), cdpPort: CDP_PORT });
  const takenOff = new RegExp(`^The page showed ${other}, which this session has not allowed, .* so it was taken off that page`);
  for (const path of ['/prefetch', '/prerender']) {
    await svc.callTool('d1', 'navigate', { url: `${site}${path}` });
    const later = await svc.callTool('d1', 'wait', { ms: 2500 });
    assert.match(resultText(later), takenOff, path);
    assert.ok(later.isError, path);
    assert.equal(view.url(), 'about:blank', path);
  }
});

test('only the main frame is checked: a frame of another origin loads', { timeout: 60_000 }, async (t) => {
  const { svc, site, hits } = await guardSetup(t, ['f1'], (other) => ({
    '/frame': `<h1>Site</h1><iframe src="${other}/frame"></iframe>`,
  }));
  const r = await svc.callTool('f1', 'navigate', { url: `${site}/frame` });
  const later = await svc.callTool('f1', 'wait', { ms: 500 });
  assert.ok(!r.isError, resultText(r));
  assert.ok(!later.isError, resultText(later));
  assert.deepEqual(hits, ['/frame']);
});

test('a page may move on within the origin it shows, also one it reached through a rule that is gone', { timeout: 60_000 }, async (t) => {
  const third: string[] = [];
  const thirdSite = await serve(t, (req, res) => {
    third.push(req.url ?? '');
    html(res, req.url === '/hop' ? "<h1>Third</h1><script>setTimeout(() => { location = '/next' }, 1500)</script>" : '<h1>Third next</h1>');
  });
  const { svc, site } = await guardSetup(t, ['g1'], () => ({}));
  td.app.db
    .prepare('INSERT INTO session_allow_rules (session_id, tool, scope) VALUES (?, ?, ?)')
    .run('g1', 'mcp__browser__navigate', thirdSite);
  // the site itself was granted, the third origin only allowed by the rule
  await svc.callTool('g1', 'navigate', { url: `${site}/ok` });
  const page = await svc.currentPage('g1');
  await page.evaluate((to) => {
    location.href = to;
  }, `${thirdSite}/hop`);
  await page.waitForURL(`${thirdSite}/hop`);
  td.app.db.prepare('DELETE FROM session_allow_rules WHERE session_id = ?').run('g1');
  const r = await svc.callTool('g1', 'wait', { text: 'Third next' });
  assert.ok(!r.isError, resultText(r));
  assert.deepEqual(
    third.filter((p) => p !== '/favicon.ico'),
    ['/hop', '/next'],
  );
});

test("a desktop view is guarded while the agent's tools run on it, and left to the user otherwise", { timeout: 60_000 }, async (t) => {
  const { hits, other, site } = await redirectingSites(t);
  const at = new Date().toISOString();
  td.app.db
    .prepare(
      "INSERT INTO sessions (id, kind, profile_id, model, title, status, permission_mode, created_at, updated_at) VALUES ('r3', 'code', 'p', 'm', 't', 'idle', 'ask', ?, ?)",
    )
    .run(at, at);
  const svc = td.app.service('browser');
  t.after(async () => {
    await c.request('browser.unbind', { id: 'r3' });
    await svc.close('r3');
  });
  const stoppedNote = new RegExp(`tried to go on to ${other}, which this session has not allowed`);
  const callAndSettle = settler(svc);
  const view = await chrome.newPage();
  await c.request('browser.bind', { id: 'r3', tabId: 'v1', targetId: await targetOf(view), cdpPort: CDP_PORT });
  await svc.callTool('r3', 'switch_tab', { id: 'v1' });
  for (const path of ['/302', '/script', '/meta']) {
    const { all } = await inTime(callAndSettle('r3', 'navigate', { url: `${site}${path}` }), 10_000, path);
    assert.match(all, stoppedNote, path);
  }
  await svc.callTool('r3', 'navigate', { url: `${site}/link` });
  assert.match((await callAndSettle('r3', 'click', { role: 'link', name: 'out' })).all, stoppedNote);
  assert.deepEqual(hits, []);
  // only the main frame is checked: a frame of another origin loads
  assert.doesNotMatch((await callAndSettle('r3', 'navigate', { url: `${site}/frame` })).all, /\[error\]/);
  assert.deepEqual(hits, ['/frame']);
  hits.length = 0;
  await view.goto(`${other}/typed`);
  assert.deepEqual(hits, ['/typed']);
});
