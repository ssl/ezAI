// The side browser's test bench: a daemon with fake engines and a Chromium with --remote-debugging-port, which stands in
// for the Electron app; shared by the browser*.test.ts files, each of which starts its own. npm test runs these files one at a
// time after the rest: several Chromiums beside the other tests made single page loads take over 10 s on CI runners.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { headlessLaunch } from '../src/modules/browser/connections.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon, tempDir } from './helpers.ts';

export interface BrowserBench {
  td: TestDaemon;
  c: TestClient;
  chrome: import('playwright-core').BrowserContext;
  cdpPort: number;
  stop(): Promise<void>;
}

export async function startBrowserBench(): Promise<BrowserBench> {
  // the Chromium of this checkout's Playwright, which preloads like Chrome does (the headless shell ignores the profile's preloading switch)
  headlessLaunch.channel = 'chromium';
  const td = await startTestDaemon();
  const c = await connect(td);
  // the browser ops answer only for sessions that exist; these tests need no turn, so a row is enough
  const at = new Date().toISOString();
  const insert = td.app.db.prepare(
    "INSERT INTO sessions (id, kind, profile_id, model, title, status, permission_mode, created_at, updated_at) VALUES (?, 'code', 'p', 'm', 't', 'idle', 'ask', ?, ?)",
  );
  for (const id of [...Array.from({ length: 9 }, (_, n) => `s${n + 1}`), 'warm']) insert.run(id, at, at);
  // the daemon's headless browser starts now, so no test's time budget pays for a cold start
  const browser = td.app.service('browser');
  await browser.currentPage('warm');
  await browser.close('warm');
  const { chromium } = await import('playwright-core');
  // port 0: Chromium picks a free one itself and writes it to this file in its profile folder
  const profile = tempDir('chrome');
  const chrome = await chromium.launchPersistentContext(profile, {
    headless: true,
    args: ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'],
  });
  // Chromium writes the file a moment after it is up, later on some systems than on others
  const portFile = join(profile, 'DevToolsActivePort');
  await until(() => existsSync(portFile), 10_000, 'Chromium writing DevToolsActivePort');
  return {
    td,
    c,
    chrome,
    cdpPort: Number(readFileSync(portFile, 'utf8').split('\n')[0]),
    async stop() {
      c.close();
      await td.stop();
      await chrome.close();
    },
  };
}

/** What these tests look at in the SDK's in-process MCP server (`instance._registeredTools` is an SDK internal). */
export interface ToolServer {
  type: string;
  name: string;
  instance: { _registeredTools: Record<string, { handler(args: object, extra: object): Promise<{ content: Array<{ text: string }> }> }> };
}
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
export const isToolServer = (x: unknown): x is ToolServer =>
  isObject(x) && typeof x.type === 'string' && typeof x.name === 'string' && isObject(x.instance) && isObject(x.instance._registeredTools);

/** A port nothing listens on. */
export const closedPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => (a && typeof a === 'object' ? resolve(a.port) : reject(new Error('no port'))));
    });
  });

export async function targetOf(page: import('playwright-core').Page): Promise<string> {
  const s = await page.context().newCDPSession(page);
  const id = (await s.send('Target.getTargetInfo')).targetInfo.targetId;
  await s.detach();
  return id;
}

export type TestContext = { after(fn: () => unknown): void };
export async function serve(t: TestContext, handler: Parameters<typeof createHttpServer>[1]): Promise<string> {
  const server = createHttpServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const a = server.address();
  assert.ok(a && typeof a === 'object');
  return `http://127.0.0.1:${a.port}`;
}
export function html(res: ServerResponse, body: string): void {
  res.setHeader('content-type', 'text/html');
  res.end(body);
}
export const resultText = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((x) => x.text ?? '').join('');
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Fails when `p` takes longer than `ms`: a guard that hangs must fail the test, not stall it until the test timeout. */
export const inTime = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, sleep(ms).then((): never => assert.fail(`${what} did not finish within ${ms} ms`))]);

/** Waits until `ok` holds, polling every 50 ms; fails after `ms`. */
export async function until(ok: () => boolean, ms: number, what: string): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await sleep(50)) if (Date.now() > end) assert.fail(`${what} did not happen within ${ms} ms`);
}

/** Two sites that record the requests they get, sessions in `ask` to browse them, and cleanup of both. */
export type Body = string | { body: string; headers: Record<string, string> };
export async function guardSetup(b: BrowserBench, t: TestContext, ids: string[], pages: (other: string) => Record<string, Body>) {
  const { td, c } = b;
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

/** Pages that ask the browser to load a page of `other` ahead and, with a `delay`, go there that much later. */
export function speculating(other: string, delay?: number): Record<string, Body> {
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

/** The other origin, which records every request it gets, and a site whose pages go on to it by redirect, script, meta refresh, link and frame. */
export async function redirectingSites(t: TestContext): Promise<{ hits: string[]; other: string; site: string }> {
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
  return { hits, other, site };
}

/** Runs the tool, then waits a moment with the wait tool: a page that navigates by itself may do so after the tool returned. */
export function settler(svc: {
  callTool(sid: string, tool: string, args: object): Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
}) {
  return async (sid: string, tool: string, args: object) => {
    const first = await svc.callTool(sid, tool, args);
    const settle = await svc.callTool(sid, 'wait', { ms: 800 });
    const all = `${first.isError ? '[error] ' : ''}${resultText(first)}\n${settle.isError ? '[error] ' : ''}${resultText(settle)}`;
    return { first, settle, all };
  };
}
