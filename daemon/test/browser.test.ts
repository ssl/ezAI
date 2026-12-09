// The side browser: binding desktop views, the tool server and ops, tabs, the desktop app, and page dialogs.

import assert from 'node:assert/strict';
import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import { after, before, test } from 'node:test';
import {
  type Body,
  type BrowserBench,
  closedPort,
  inTime,
  isToolServer,
  resultText,
  guardSetup as setupGuard,
  sleep,
  startBrowserBench,
  type TestContext,
  targetOf,
  until,
} from './browser-bench.ts';
import { must, useFakeEngines } from './helpers.ts';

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
