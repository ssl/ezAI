// Connecting to the desktop app over CDP: a try that stalls is tried again, and a view that cannot answer does not hold up the rest.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { startCdpRelay } from '../src/modules/browser/cdp-relay.ts';
import { createConnections } from '../src/modules/browser/connections.ts';
import { closedPort, inTime, serve, sleep, type TestContext, until } from './browser-bench.ts';
import { tempDir } from './helpers.ts';

let chrome: import('playwright-core').BrowserContext;
let cdpPort = 0;
before(async () => {
  const { chromium } = await import('playwright-core');
  const profile = tempDir('chrome');
  chrome = await chromium.launchPersistentContext(profile, {
    headless: true,
    args: ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'],
  });
  const portFile = join(profile, 'DevToolsActivePort');
  await until(() => existsSync(portFile), 10_000, 'Chromium writing DevToolsActivePort');
  cdpPort = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
});
after(() => chrome.close());

const pageUrls = (br: import('playwright-core').Browser) =>
  br
    .contexts()
    .flatMap((ctx) => ctx.pages())
    .map((p) => p.url());

/** A stand-in for the app's CDP endpoint that takes the WebSocket but answers nothing the first `stalls` times, then passes on to Chromium. */
async function stallingEndpoint(t: TestContext, stalls: number): Promise<{ port: number; sockets: () => number }> {
  const real: string = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json()).webSocketDebuggerUrl;
  let sockets = 0;
  const http: Server = createServer((req, res) => {
    const a = http.address();
    const port = a && typeof a === 'object' ? a.port : 0;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/standin`, url: req.url }));
  });
  const wss = new WebSocketServer({ server: http });
  wss.on('connection', (ws) => {
    if (++sockets <= stalls) return; // connected, and then silence
    const up = new WebSocket(real, { perMessageDeflate: false });
    const early: string[] = [];
    up.on('open', () => {
      for (const m of early.splice(0)) up.send(m);
    });
    ws.on('message', (m) => (up.readyState === WebSocket.OPEN ? up.send(String(m)) : early.push(String(m))));
    up.on('message', (m) => ws.send(String(m)));
    ws.on('close', () => up.close());
    up.on('close', () => ws.close());
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    http.close();
  });
  const a = http.address();
  return { port: a && typeof a === 'object' ? a.port : 0, sockets: () => sockets };
}

test('a connection that stalls after the WebSocket opened is tried again, and the next try connects', { timeout: 30_000 }, async (t) => {
  const page = await chrome.newPage();
  t.after(() => page.close());
  await page.goto('about:blank#standin');
  const ep = await stallingEndpoint(t, 1);
  const gone: string[] = [];
  const conns = createConnections((k) => void gone.push(k), { attemptMs: 1_500, firstDelayMs: 100, retryMs: 10_000 });
  t.after(() => conns.close());
  const br = await inTime(conns.desktop(ep.port), 10_000, 'connecting');
  assert.equal(ep.sockets(), 2);
  assert.ok(pageUrls(br).includes('about:blank#standin'));
  // the same connection is shared until it goes
  assert.equal(await conns.desktop(ep.port), br);
  assert.deepEqual(gone, []);
});

test('a connection that keeps stalling fails once the retries are used up', { timeout: 30_000 }, async (t) => {
  const ep = await stallingEndpoint(t, 99);
  const conns = createConnections(() => {}, { attemptMs: 500, firstDelayMs: 100, retryMs: 1_000 });
  t.after(() => conns.close());
  await assert.rejects(inTime(conns.desktop(ep.port), 10_000, 'giving up'), /Timeout/);
  assert.ok(ep.sockets() >= 2, `tried ${ep.sockets()} times`);
  // a later call starts over
  const before = ep.sockets();
  await assert.rejects(conns.desktop(ep.port));
  assert.ok(ep.sockets() > before);
});

test('close ends the wait between tries at once, well inside the time the supervisor gives a stop', { timeout: 30_000 }, async (t) => {
  const ep = await stallingEndpoint(t, 99);
  const conns = createConnections(() => {}, { attemptMs: 300, firstDelayMs: 10_000, retryMs: 30_000 });
  const connecting = conns.desktop(ep.port);
  connecting.catch(() => {});
  await until(() => ep.sockets() >= 1, 5_000, 'the first try');
  // past the first try's 300 ms: waiting 10 s for the next
  await sleep(600);
  await inTime(conns.close(), 1_000, 'closing');
  await assert.rejects(inTime(connecting, 1_000, 'giving up'), /Timeout/);
  assert.equal(ep.sockets(), 1);
});

test('a port nothing listens on fails at once, without the retries', { timeout: 30_000 }, async (t) => {
  const conns = createConnections(() => {}, { attemptMs: 500, firstDelayMs: 100, retryMs: 20_000 });
  t.after(() => conns.close());
  await assert.rejects(inTime(conns.desktop(await closedPort()), 1_000, 'giving up'), /nothing listens/);
});

const browserEndpoint = async (): Promise<string> =>
  (await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json()).webSocketDebuggerUrl;

/** 'open', or the HTTP status that refused the WebSocket, or the error code of a refused connection. */
const opening = (ws: WebSocket): Promise<string | number> =>
  new Promise((resolve) => {
    ws.once('open', () => resolve('open'));
    ws.once('unexpected-response', (req, res) => {
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    ws.once('error', (e) => resolve((e as { code?: string }).code ?? e.message));
  });

test("the relay refuses a WebSocket that comes with an Origin, as a web page's does", async (t) => {
  const relay = await startCdpRelay(await browserEndpoint());
  t.after(() => relay.close());
  assert.equal(await opening(new WebSocket(relay.url, { origin: 'http://evil.example' })), 401);
  const ws = new WebSocket(relay.url);
  t.after(() => ws.terminate());
  assert.equal(await opening(ws), 'open');
});

test('the relay takes one client: one of two that connect at once is closed, and later ones are refused', async (t) => {
  const relay = await startCdpRelay(await browserEndpoint());
  t.after(() => relay.close());
  const clients = [new WebSocket(relay.url), new WebSocket(relay.url)];
  t.after(() => {
    for (const ws of clients) ws.terminate();
  });
  const closed = new Set<WebSocket>();
  for (const ws of clients) ws.once('close', () => closed.add(ws));
  assert.deepEqual(await Promise.all(clients.map(opening)), ['open', 'open']);
  await until(() => closed.size > 0, 5_000, 'one client closed');
  await sleep(200);
  assert.equal(closed.size, 1);
  const kept = clients.find((ws) => !closed.has(ws));
  assert.equal(kept?.readyState, WebSocket.OPEN);
  // the one kept is relayed to the browser
  const reply = new Promise<{ id?: number; result?: { product?: string } }>((resolve) =>
    kept?.once('message', (m) => resolve(JSON.parse(String(m)))),
  );
  kept?.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
  assert.match((await reply).result?.product ?? '', /Chrome/);
  assert.equal(await opening(new WebSocket(relay.url)), 'ECONNREFUSED');
});

test('a view held in a dialog or waiting on a page that never comes does not hold up the connection', { timeout: 60_000 }, async (t) => {
  const site = await serve(t, (req, res) => {
    if (req.url === '/never') return; // the page never comes
    res.setHeader('content-type', 'text/html');
    res.end('<title>held</title><script>setTimeout(() => { document.title = "answer " + confirm("Keep going?") }, 100)</script>');
  });
  const ok = await chrome.newPage();
  await ok.goto('about:blank#fine');
  const held = await chrome.newPage();
  const loading = await chrome.newPage();
  t.after(async () => {
    for (const p of [ok, held, loading]) await p.close().catch(() => {});
  });
  // this test's own Playwright holds the dialog open, as the app's panel does until the user answers
  let dialog: import('playwright-core').Dialog | null = null;
  held.on('dialog', (d) => {
    dialog = d;
  });
  await held.goto(`${site}/confirm`);
  await until(() => !!dialog, 5_000, 'the dialog opening');
  void loading.goto(`${site.replace('127.0.0.1', 'localhost')}/never`).catch(() => {});
  await sleep(300);

  // Playwright on its own waits for every page to answer and times out
  const { chromium } = await import('playwright-core');
  await assert.rejects(chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 2_000 }), /Timeout/);

  const conns = createConnections(() => {}, { attemptMs: 5_000, retryMs: 0 });
  t.after(() => conns.close());
  const br = await inTime(conns.desktop(cdpPort), 5_000, 'connecting');
  assert.ok(pageUrls(br).includes('about:blank#fine'));
  assert.ok(!pageUrls(br).includes(`${site}/confirm`));

  // once answered the view comes in like a page that just opened, and can be driven
  const answered = dialog as import('playwright-core').Dialog | null;
  await answered?.accept();
  await until(() => pageUrls(br).includes(`${site}/confirm`), 5_000, 'the answered view showing up');
  const view = br
    .contexts()
    .flatMap((ctx) => ctx.pages())
    .find((p) => p.url() === `${site}/confirm`);
  assert.equal(await view?.evaluate(() => document.title), 'answer true');
});

test('a dialog in a view no session has bound yet is left to the user', { timeout: 30_000 }, async (t) => {
  const conns = createConnections(() => {}, { retryMs: 0 });
  t.after(() => conns.close());
  await conns.desktop(cdpPort);
  const view = await chrome.newPage();
  t.after(() => view.close().catch(() => {}));
  const seen: string[] = [];
  const closed: string[] = [];
  let dialog: import('playwright-core').Dialog | null = null;
  view.on('dialog', (d) => {
    dialog = d;
    seen.push(d.message());
  });
  view.on('dialogclosed', (d) => void closed.push(d.message()));
  void view.evaluate(() => confirm('Mine?')).catch(() => {});
  await until(() => seen.length === 1, 5_000, 'the dialog opening');
  await sleep(500);
  assert.deepEqual(closed, []);
  await (dialog as import('playwright-core').Dialog | null)?.dismiss();
});
