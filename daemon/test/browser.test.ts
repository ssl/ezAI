// A Chromium with --remote-debugging-port stands in for the Electron app.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { httpOrigin } from '../src/sessions/browser-tools.ts';
import { connect, must, startTestDaemon, type TestClient, type TestDaemon, tempDir, useFakeEngines } from './helpers.ts';

useFakeEngines();
let CDP_PORT = 0;
let td: TestDaemon;
let c: TestClient;
let chrome: import('playwright-core').BrowserContext;
before(async () => {
  td = await startTestDaemon();
  c = await connect(td);
  // the browser ops answer only for sessions that exist; these tests need no turn, so a row is enough
  const at = new Date().toISOString();
  const insert = td.app.db.prepare(
    "INSERT INTO sessions (id, kind, profile_id, model, title, status, permission_mode, created_at, updated_at) VALUES (?, 'code', 'p', 'm', 't', 'idle', 'ask', ?, ?)",
  );
  for (let n = 1; n <= 9; n++) insert.run(`s${n}`, at, at);
  const { chromium } = await import('playwright-core');
  // port 0: Chromium picks a free one itself and writes it to this file in its profile folder
  const profile = tempDir('chrome');
  chrome = await chromium.launchPersistentContext(profile, {
    headless: true,
    args: ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'],
  });
  // Chromium writes the file a moment after it is up, later on some systems than on others
  const portFile = join(profile, 'DevToolsActivePort');
  await until(() => existsSync(portFile), 10_000, 'Chromium writing DevToolsActivePort');
  CDP_PORT = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
});
after(async () => {
  c.close();
  await td.stop();
  await chrome.close();
});

/** What these tests look at in the SDK's in-process MCP server (`instance._registeredTools` is an SDK internal). */
interface ToolServer {
  type: string;
  name: string;
  instance: { _registeredTools: Record<string, { handler(args: object, extra: object): Promise<{ content: Array<{ text: string }> }> }> };
}
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
const isToolServer = (x: unknown): x is ToolServer =>
  isObject(x) && typeof x.type === 'string' && typeof x.name === 'string' && isObject(x.instance) && isObject(x.instance._registeredTools);

/** A port nothing listens on. */
const closedPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => (a && typeof a === 'object' ? resolve(a.port) : reject(new Error('no port'))));
    });
  });

async function targetOf(page: import('playwright-core').Page): Promise<string> {
  const s = await page.context().newCDPSession(page);
  const id = (await s.send('Target.getTargetInfo')).targetInfo.targetId;
  await s.detach();
  return id;
}

test('bind: the session uses exactly the desktop view (same page, same URL)', { timeout: 60_000 }, async () => {
  const page = await chrome.newPage();
  await page.goto(`${td.url}/healthz`);
  const other = await chrome.newPage();
  await other.goto('about:blank');
  const r = await c.request('browser.bind', { id: 's1', targetId: await targetOf(page), cdpPort: CDP_PORT });
  assert.equal(r.url, `${td.url}/healthz`);
  assert.equal(td.app.service('browser').isDesktop('s1'), true);
  await c.request('browser.unbind', { id: 's1' });
  assert.equal(td.app.service('browser').isDesktop('s1'), false);
});

test('bind errors: unknown target is not_found, closed port is unavailable', { timeout: 60_000 }, async () => {
  assert.equal((await c.raw('browser.bind', { id: 's2', targetId: 'nope', cdpPort: CDP_PORT })).error?.code, 'not_found');
  assert.equal((await c.raw('browser.bind', { id: 's2', targetId: 'x', cdpPort: await closedPort() })).error?.code, 'unavailable');
});

test('Claude tool server exists; only the tools that look at the current page are auto-allowed', { timeout: 60_000 }, async () => {
  const svc = td.app.service('browser');
  const server = await svc.mcpServer('s3');
  assert.ok(isToolServer(server));
  assert.equal(server.type, 'sdk');
  assert.equal(server.name, 'browser');
  assert.deepEqual([...svc.autoAllowed].sort(), [
    'mcp__browser__screenshot',
    'mcp__browser__scroll',
    'mcp__browser__snapshot',
    'mcp__browser__tabs',
    'mcp__browser__wait',
  ]);
  assert.equal(svc.isDesktop('s3'), false);
});

test('the browser ops answer not_found for a session or tab that does not exist', async () => {
  for (const [op, params] of [
    ['browser.bind', { id: 'nope', targetId: 'x', cdpPort: CDP_PORT }],
    ['browser.activate', { id: 'nope', tabId: 't1' }],
    ['browser.close', { id: 'nope' }],
    ['browser.activate', { id: 's3', tabId: 'no-such-tab' }],
  ] as const)
    assert.equal((await c.raw(op, params)).error?.code, 'not_found', `${op} ${JSON.stringify(params)}`);
});

test('callTool runs a tool by name, the same one the tool server calls; unknown tools and wrong arguments are refused', async () => {
  const svc = td.app.service('browser');
  const direct = await svc.callTool('s3b', 'tabs', {});
  assert.deepEqual(direct, { content: [{ type: 'text', text: 'No tabs open yet. Use navigate or new_tab.' }] });
  const server = await svc.mcpServer('s3b');
  assert.ok(isToolServer(server));
  assert.deepEqual(await must(server.instance._registeredTools.tabs, 'tabs tool').handler({}, {}), direct);
  await assert.rejects(svc.callTool('s3b', 'no_such_tool', {}), /unknown browser tool no_such_tool/);
  await assert.rejects(svc.callTool('s3b', 'constructor', {}), /unknown browser tool/);
  await assert.rejects(svc.callTool('s3b', 'switch_tab', { id: 7 })); // not a string: refused before anything is switched
  await assert.rejects(svc.callTool('s3b', 'switch_tab', null));
});

test('several desktop tabs per session: bind each, switch, unbind one', { timeout: 60_000 }, async () => {
  const [p1, p2] = [await chrome.newPage(), await chrome.newPage()];
  await p1.goto(`${td.url}/healthz`);
  await p2.goto('about:blank');
  await c.request('browser.bind', { id: 's4', tabId: 't1', targetId: await targetOf(p1), cdpPort: CDP_PORT });
  await c.request('browser.bind', { id: 's4', tabId: 't2', targetId: await targetOf(p2), cdpPort: CDP_PORT });
  const svc = td.app.service('browser');
  let tabs = svc.tabList('s4');
  assert.deepEqual(
    tabs.map((t) => t.id),
    ['t1', 't2'],
  );
  assert.equal(tabs.find((t) => t.active)?.id, 't1'); // the first view stays the one Claude works in
  assert.equal((await svc.currentPage('s4')).url(), `${td.url}/healthz`);
  await c.request('browser.activate', { id: 's4', tabId: 't2' });
  assert.equal((await svc.currentPage('s4')).url(), 'about:blank');
  await c.request('browser.unbind', { id: 's4', tabId: 't2' }); // closing the active tab falls back to the other one
  tabs = svc.tabList('s4');
  assert.deepEqual(
    tabs.map((t) => t.id),
    ['t1'],
  );
  assert.equal(tabs[0]?.active, true);
  await c.request('browser.unbind', { id: 's4' });
  assert.equal(svc.isDesktop('s4'), false);
});

test('opening the panel while Claude works headless: the desktop view takes over on the same page', { timeout: 90_000 }, async () => {
  const svc = td.app.service('browser');
  const headless = await svc.currentPage('s5'); // Claude started browsing; the panel was never opened
  await headless.goto(`${td.url}/healthz`);
  assert.equal(svc.isDesktop('s5'), false);
  const view = await chrome.newPage(); // the desktop view, still blank
  await c.request('browser.bind', { id: 's5', tabId: 't1', targetId: await targetOf(view), cdpPort: CDP_PORT });
  assert.equal(svc.isDesktop('s5'), true);
  assert.equal(view.url(), `${td.url}/healthz`); // the user sees what Claude was looking at
  assert.equal(headless.isClosed(), true);
  assert.equal((await svc.currentPage('s5')).url(), `${td.url}/healthz`); // the next tool call lands on the desktop view
  await c.request('browser.unbind', { id: 's5' });
});

test('a tool call that loses its tab underneath is retried on the new one', { timeout: 60_000 }, async (t) => {
  const svc = td.app.service('browser');
  const server = await svc.mcpServer('s6');
  assert.ok(isToolServer(server));
  const tools = server.instance._registeredTools;
  assert.ok(tools.new_tab && tools.switch_tab && tools.close_tab && tools.tabs, 'tab tools exist');
  // a page whose text arrives only when the test lets it, so the tool call cannot be done before the takeover
  const held: ServerResponse[] = [];
  let arrived = () => {};
  const site = createHttpServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url !== '/held')
      return void res.end(
        "<p>Loading</p><script>fetch('/held').then((r) => r.text()).then((t) => { document.body.innerHTML = t; })</script>",
      );
    held.push(res);
    arrived();
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const address = site.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}/`;
  const asked = (n: number) =>
    new Promise<void>((resolve) => {
      arrived = () => held.length >= n && resolve();
      arrived();
    });

  const headless = await svc.currentPage('s6');
  await headless.goto(origin);
  const slow = must(tools.wait, 'wait tool').handler({ text: 'Held page' }, {});
  const view = await chrome.newPage();
  // the takeover closes the headless tab under the call and loads its page in the view
  await c.request('browser.bind', { id: 's6', tabId: 't1', targetId: await targetOf(view), cdpPort: CDP_PORT });
  assert.equal(headless.isClosed(), true);
  assert.equal(view.url(), origin);
  await asked(2);
  for (const res of held) res.end('<h1>Held page</h1>');
  const out = await slow;
  assert.match(out.content[0]?.text ?? '', /Held page/);
  const list = await tools.tabs.handler({}, {});
  assert.match(list.content[0]?.text ?? '', /t1/);
  await c.request('browser.unbind', { id: 's6' });
});

type TestContext = { after(fn: () => unknown): void };
async function serve(t: TestContext, handler: Parameters<typeof createHttpServer>[1]): Promise<string> {
  const server = createHttpServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const a = server.address();
  assert.ok(a && typeof a === 'object');
  return `http://127.0.0.1:${a.port}`;
}
function html(res: ServerResponse, body: string): void {
  res.setHeader('content-type', 'text/html');
  res.end(body);
}
const resultText = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((x) => x.text ?? '').join('');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Fails when `p` takes longer than `ms`: a guard that hangs must fail the test, not stall it until the test timeout. */
const inTime = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, sleep(ms).then((): never => assert.fail(`${what} did not finish within ${ms} ms`))]);

test('a tab never sends a request for a page of an origin the session has not allowed', { timeout: 120_000 }, async (t) => {
  // every request the other origin gets is recorded: none may arrive while the session has not allowed it
  const hits: string[] = [];
  const other = await serve(t, (req, res) => {
    hits.push(req.url ?? '');
    if (req.url?.startsWith('/pic')) {
      res.setHeader('content-type', 'image/svg+xml');
      res.end('<svg xmlns="http://www.w3.org/2000/svg"/>');
    } else html(res, '<h1>Other site</h1>');
  });
  const site = await serve(t, (req, res) => {
    const to = `${other}${req.url}?d=secret`;
    if (req.url === '/302') {
      res.writeHead(302, { location: to });
      res.end();
    } else if (req.url === '/script') html(res, `<h1>Site</h1><script>location = ${JSON.stringify(to)}</script>`);
    else if (req.url === '/meta') html(res, `<meta http-equiv="refresh" content="0;url=${to}"><h1>Site</h1>`);
    else if (req.url === '/later') html(res, `<h1>Site</h1><script>setTimeout(() => { location = ${JSON.stringify(to)} }, 300)</script>`);
    else if (req.url === '/link')
      html(res, `<a href="${to}">out</a> <a href="${to}-new" target="_blank">out new</a> <a href="/script">in</a>`);
    else if (req.url === '/pic') html(res, `<h1>Site</h1><img src="${other}/pic">`);
    else if (req.url === '/frame') html(res, `<h1>Site</h1><iframe src="${other}/frame"></iframe>`);
    else html(res, '<h1>Site</h1>');
  });
  const at = new Date().toISOString();
  const insert = td.app.db.prepare(
    "INSERT INTO sessions (id, kind, profile_id, model, title, status, permission_mode, created_at, updated_at) VALUES (?, 'code', 'p', 'm', 't', 'idle', ?, ?, ?)",
  );
  insert.run('r1', 'ask', at, at);
  insert.run('r2', 'bypass', at, at);
  insert.run('r3', 'ask', at, at);
  insert.run('r4', 'ask', at, at);
  const svc = td.app.service('browser');
  t.after(async () => {
    await c.request('browser.unbind', { id: 'r3' });
    for (const sid of ['r1', 'r2', 'r3', 'r4']) await svc.close(sid);
    // the tab events of these sessions are not for the tests after this one
    for (let i = c.events.length - 1; i >= 0; i--) {
      const e = c.events[i];
      if (e && 'sid' in e && typeof e.sid === 'string' && /^r[1-4]$/.test(e.sid)) c.events.splice(i, 1);
    }
  });
  const text = resultText;
  const stoppedNote = new RegExp(`tried to go on to ${other}, which this session has not allowed`);
  /** Runs the tool, then waits a moment with the wait tool: a page that navigates by itself may do so after the tool returned. */
  const callAndSettle = async (sid: string, tool: string, args: object) => {
    const first = await svc.callTool(sid, tool, args);
    const settle = await svc.callTool(sid, 'wait', { ms: 800 });
    return { first, settle, all: `${first.isError ? '[error] ' : ''}${text(first)}\n${settle.isError ? '[error] ' : ''}${text(settle)}` };
  };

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
  assert.match(text(await svc.callTool('r1', 'navigate', { url: `${site}/pic` })), /Site/);
  await svc.callTool('r1', 'wait', { ms: 300 });
  assert.deepEqual(hits, ['/pic']);
  hits.length = 0;

  // the origin that was asked for is no redirect
  assert.match(text(await svc.callTool('r1', 'navigate', { url: `${other}/direct` })), /Other site/);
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

  // a desktop view is guarded while the agent's tools run on it, and left to the user otherwise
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

/** Two sites that record the requests they get, sessions in `ask` to browse them, and cleanup of both. */
type Body = string | { body: string; headers: Record<string, string> };
async function guardSetup(t: TestContext, ids: string[], pages: (other: string) => Record<string, Body>) {
  const hits: string[] = [];
  const siteHits: string[] = [];
  const other = await serve(t, (req, res) => {
    hits.push(req.url ?? '');
    html(res, '<h1>Other site</h1>');
  });
  const bodies = pages(other);
  const site = await serve(t, (req, res) => {
    const path = req.url ?? '';
    siteHits.push(path);
    if (path === '/pic.svg') {
      res.setHeader('content-type', 'image/svg+xml');
      res.setHeader('cache-control', 'max-age=3600');
      return void res.end('<svg xmlns="http://www.w3.org/2000/svg"/>');
    }
    const body = bodies[path] ?? '<h1>Site OK</h1>';
    if (typeof body === 'string') return html(res, body);
    res.writeHead(200, body.headers);
    res.end(body.body);
  });
  const at = new Date().toISOString();
  const insert = td.app.db.prepare(
    "INSERT INTO sessions (id, kind, profile_id, model, title, status, permission_mode, created_at, updated_at) VALUES (?, 'code', 'p', 'm', 't', 'idle', 'ask', ?, ?)",
  );
  for (const id of ids) insert.run(id, at, at);
  const svc = td.app.service('browser');
  t.after(async () => {
    for (const id of ids) await svc.close(id);
    for (let i = c.events.length - 1; i >= 0; i--) {
      const e = c.events[i];
      if (e && 'sid' in e && typeof e.sid === 'string' && ids.includes(e.sid)) c.events.splice(i, 1);
    }
  });
  const stoppedNote = new RegExp(`tried to go on to ${other}, which this session has not allowed`);
  return { svc, site, other, hits, siteHits, stoppedNote };
}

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

/** Waits until `ok` holds, polling every 50 ms; fails after `ms`. */
async function until(ok: () => boolean, ms: number, what: string): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await sleep(50)) if (Date.now() > end) assert.fail(`${what} did not happen within ${ms} ms`);
}

/** Pages that ask the browser to load a page of `other` ahead and, with a `delay`, go there that much later. */
function speculating(other: string, delay?: number): Record<string, Body> {
  const go = (path: string) => (delay === undefined ? '' : `<script>setTimeout(() => { location = '${other}${path}' }, ${delay})</script>`);
  const rules = (kind: string, path: string) => JSON.stringify({ [kind]: [{ source: 'list', urls: [`${other}${path}`] }] });
  return {
    '/prefetch': `<h1>Site</h1><script type="speculationrules">${rules('prefetch', '/prefetched')}</script>${go('/prefetched')}`,
    '/prerender': `<h1>Site</h1><script type="speculationrules">${rules('prerender', '/prerendered')}</script>${go('/prerendered')}`,
    '/header': {
      headers: { 'content-type': 'text/html', 'speculation-rules': '"/rules.json"' },
      body: `<h1>Site</h1>${go('/from-header')}`,
    },
    '/rules.json': { headers: { 'content-type': 'application/speculationrules+json' }, body: rules('prefetch', '/from-header') },
  };
}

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
  const { site, other, hits } = await guardSetup(t, [], (o) => speculating(o));
  // a browser of its own, where preloading is on, to reach what a preloaded page does
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await (await browser.newContext()).newPage();
  const fakeApp = { services: { sessions: { pageAllowed: () => false } } } as unknown as typeof td.app;
  const guard = (await import('../src/modules/browser/guard.ts')).createNavigationGuard(fakeApp);
  const tab = { id: 'h1', desktop: false, page };
  const goOn = async (p: typeof page, path: string) => {
    await until(() => hits.length > 0, 10_000, `${path}: the page ahead asked for`);
    await p.evaluate((to) => {
      location.href = to;
    }, `${other}${path}`);
  };
  for (const [path, ahead] of [
    ['/prefetch', '/prefetched'],
    ['/prerender', '/prerendered'],
  ] as const) {
    hits.length = 0;
    await guard.hold('x', tab, async () => {
      guard.grant(page, site);
      await page.goto(`${site}${path}`);
    });
    await goOn(page, ahead);
    await until(() => page.url() === 'about:blank', 10_000, `${path}: the tab taken off the page`);
    assert.deepEqual(guard.takeStopped('x'), { held: [], left: [other] }, path);
  }
  // a window the page opens is closed instead
  hits.length = 0;
  const popup = page.waitForEvent('popup');
  await guard.hold('x', tab, async () => {
    await page.goto(`${site}/ok`);
    await page.evaluate(() => void window.open('/prefetch'));
  });
  const win = await popup;
  await goOn(win, '/prefetched');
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

test('the headless browser keeps its HTTP cache: a picture two pages share is fetched once', { timeout: 60_000 }, async (t) => {
  const { svc, site, siteHits } = await guardSetup(t, ['k1'], () => ({
    '/one': '<h1>One</h1><img src="/pic.svg">',
    '/two': '<h1>Two</h1><img src="/pic.svg">',
  }));
  await svc.callTool('k1', 'navigate', { url: `${site}/one` });
  await svc.callTool('k1', 'navigate', { url: `${site}/two` });
  assert.equal(siteHits.filter((p) => p === '/pic.svg').length, 1, siteHits.join(' '));
});

test('browser.close closes the headless tabs of a session', { timeout: 60_000 }, async () => {
  const svc = td.app.service('browser');
  const page = await svc.currentPage('s8');
  assert.deepEqual(await c.request('browser.close', { id: 's8' }), {});
  assert.equal(page.isClosed(), true);
  assert.deepEqual(svc.tabList('s8'), []);
});

test('a session closed while its first headless page is being made keeps no tab', { timeout: 60_000 }, async () => {
  const svc = td.app.service('browser');
  const pending = svc.currentPage('s9');
  await svc.close('s9');
  await assert.rejects(pending, /the session was closed/);
  assert.deepEqual(svc.tabList('s9'), []);
});

test('with the desktop app around, Claude works in its views: it asks for the panel, for a tab, and the app closes what it owns', {
  timeout: 90_000,
}, async () => {
  const svc = td.app.service('browser');
  const server = await svc.mcpServer('s7');
  assert.ok(isToolServer(server));
  const tools = server.instance._registeredTools;
  const text = (r: { content: Array<{ text: string }> }) => r.content[0]?.text ?? '';
  assert.deepEqual(c.eventsOf('browser.wantPane'), []);

  assert.deepEqual(await c.request('browser.hello'), {});
  const first = svc.currentPage('s7');
  assert.deepEqual(await c.waitEvent('browser.wantPane'), { ev: 'browser.wantPane', sid: 's7' });
  const panel = await chrome.newPage();
  await c.request('browser.bind', { id: 's7', tabId: 't1', targetId: await targetOf(panel), cdpPort: CDP_PORT });
  assert.equal(await targetOf(await first), await targetOf(panel));
  assert.equal(svc.isDesktop('s7'), true);

  const opened = must(tools.new_tab, 'new_tab tool').handler({}, {});
  const want = await c.waitEvent('browser.wantTab', (e) => e.sid === 's7');
  const second = await chrome.newPage();
  await c.request('browser.bind', { id: 's7', tabId: want.tabId, targetId: await targetOf(second), cdpPort: CDP_PORT });
  assert.match(text(await opened), new RegExp(`^Opened tab ${want.tabId}\\.`));
  assert.deepEqual(await c.waitEvent('browser.active'), { ev: 'browser.active', sid: 's7', tabId: want.tabId });
  assert.equal(await targetOf(await svc.currentPage('s7')), await targetOf(second));

  // the view is the app's: the daemon forgets the tab and asks the app to close it
  assert.match(text(await must(tools.close_tab, 'close_tab tool').handler({ id: want.tabId }, {})), new RegExp(`^Closed ${want.tabId}\\.`));
  assert.deepEqual(await c.waitEvent('browser.wantClose'), { ev: 'browser.wantClose', sid: 's7', tabId: want.tabId });
  assert.deepEqual(await c.waitEvent('browser.active'), { ev: 'browser.active', sid: 's7', tabId: 't1' });
  assert.equal(second.isClosed(), false);
  assert.deepEqual(
    svc.tabList('s7').map((tab) => tab.id),
    ['t1'],
  );

  assert.deepEqual(await c.request('browser.close', { id: 's7' }), {});
  assert.deepEqual(svc.tabList('s7'), []);
  assert.equal(panel.isClosed(), false);
  assert.equal((await c.raw('browser.close', {})).error?.code, 'bad_request');
});

const firstText = (r: { content: Array<{ type: string; text?: string }> }) => r.content[0]?.text;
const dialogPages = {
  '/alert': '<h1>Alerting</h1><script>alert("hello from the page")</script>',
  '/ask':
    "<h1>Ask</h1><button onclick=\"document.title = String(confirm('Delete it?'))\">confirm</button><button onclick=\"document.title = String(prompt('Your name?', 'nobody'))\">prompt</button>",
  '/leave':
    '<h1>Leave</h1><button onclick="document.title = \'touched\'">touch</button><script>onbeforeunload = (e) => { e.preventDefault() }</script>',
  '/opens': "<h1>Opens</h1><script>window.open('/window-alert')</script>",
  '/window-alert': '<h1>Window</h1><script>setTimeout(() => alert("from the window"), 300)</script>',
  '/later': '<h1>Later</h1><script>setTimeout(() => { document.title = String(confirm("Keep going?")) }, 300)</script>',
};

test('a page dialog never holds up a tool call: alerts are accepted, the rest dismissed unless the agent says otherwise', {
  timeout: 90_000,
}, async (t) => {
  const { svc, site } = await guardSetup(t, ['dg1'], () => dialogPages);
  const call = (tool: string, args: object = {}) => inTime(svc.callTool('dg1', tool, args), 10_000, tool);
  const title = async () => (await svc.currentPage('dg1')).title();

  const alerted = await call('navigate', { url: `${site}/alert` });
  assert.ok(!alerted.isError);
  assert.equal(firstText(alerted), 'The page showed an alert: "hello from the page"');
  assert.match(resultText(alerted), /Alerting/);

  await call('navigate', { url: `${site}/ask` });
  const dismissed = await call('click', { role: 'button', name: 'confirm' });
  assert.match(
    resultText(dismissed),
    /The page showed a confirm, which was dismissed: "Delete it\?"\. To accept the next one, call dialog/,
  );
  assert.equal(await title(), 'false');
  assert.match(resultText(await call('click', { role: 'button', name: 'prompt' })), /a prompt, which was dismissed: "Your name\?"/);
  assert.equal(await title(), 'null');

  // the agent's answer holds for its next tool call only
  assert.match(resultText(await call('dialog', { accept: true })), /^The next confirm, prompt or leave-page dialog .* will be accepted\.$/);
  assert.equal(
    firstText(await call('click', { role: 'button', name: 'confirm' })),
    'The page showed a confirm, which was accepted: "Delete it?".',
  );
  assert.equal(await title(), 'true');
  await call('dialog', { accept: true, text: 'Ann' });
  assert.match(resultText(await call('click', { role: 'button', name: 'prompt' })), /a prompt, which was answered with "Ann"/);
  assert.equal(await title(), 'Ann');
  await call('dialog', { accept: true });
  await call('snapshot');
  assert.match(resultText(await call('click', { role: 'button', name: 'confirm' })), /which was dismissed/);
  assert.equal(await title(), 'false');

  // a page that asks before it is left stays, and the call says why
  await call('navigate', { url: `${site}/leave` });
  await call('click', { role: 'button', name: 'touch' });
  const stayed = await svc.callTool('dg1', 'navigate', { url: `${site}/ok` }).then(resultText, (e: Error) => e.message);
  assert.match(stayed, /The page asked before it was left, which was dismissed, so it stayed/);
  assert.match((await svc.currentPage('dg1')).url(), /\/leave$/);
  await call('dialog', { accept: true });
  const left = await call('navigate', { url: `${site}/ok` });
  assert.match(resultText(left), /which was accepted, so it was left/);
  assert.match(resultText(left), /Site OK/);

  // a window a page opened is watched as well; what it showed after the call comes with the next one
  await call('navigate', { url: `${site}/opens` });
  let later = '';
  for (let i = 0; i < 20 && !later.includes('from the window'); i++) later += resultText(await call('wait', { ms: 300 }));
  assert.match(later, /The page showed an alert: "from the window"/);
});

test('in a desktop view a dialog is left to the user until a tool runs on it; the dialog tool answers one that is open', {
  timeout: 90_000,
}, async (t) => {
  const { svc, site } = await guardSetup(t, ['dg2'], () => dialogPages);
  const view = await chrome.newPage();
  // the app leaves a dialog to the user, whereas this test's own Playwright would dismiss it
  const seen: string[] = [];
  const closed: string[] = [];
  view.on('dialog', (d) => void seen.push(d.message()));
  view.on('dialogclosed', (d) => void closed.push(d.message()));
  await c.request('browser.bind', { id: 'dg2', tabId: 'v1', targetId: await targetOf(view), cdpPort: CDP_PORT });
  t.after(() => c.request('browser.unbind', { id: 'dg2' }));
  await svc.callTool('dg2', 'switch_tab', { id: 'v1' });
  const call = (tool: string, args: object = {}) => inTime(svc.callTool('dg2', tool, args), 10_000, tool);

  assert.equal(firstText(await call('navigate', { url: `${site}/alert` })), 'The page showed an alert: "hello from the page"');
  await call('navigate', { url: `${site}/ask` });
  assert.match(resultText(await call('click', { role: 'button', name: 'confirm' })), /a confirm, which was dismissed/);

  // the user's own dialog stays open while no tool runs
  await view.goto(`${site}/later`);
  await until(() => seen.includes('Keep going?'), 5_000, 'the dialog opening');
  await sleep(500);
  assert.deepEqual(
    closed.filter((m) => m === 'Keep going?'),
    [],
  );
  // the tool list does not wait on a page held up by it
  assert.match(resultText(await call('tabs')), /v1/);
  // the next tool on the view answers it, and is not held up by it
  const snap = await call('snapshot');
  assert.match(resultText(snap), /The page showed a confirm, which was dismissed: "Keep going\?"/);
  assert.match(resultText(snap), /Later/);
  assert.equal(await view.title(), 'false');

  await view.goto(`${site}/later`);
  await until(() => seen.filter((m) => m === 'Keep going?').length === 2, 5_000, 'the second dialog opening');
  const answered = await call('dialog', { accept: true });
  assert.match(resultText(answered), /a confirm, which was accepted: "Keep going\?"/);
  assert.equal(await view.title(), 'true');
});
