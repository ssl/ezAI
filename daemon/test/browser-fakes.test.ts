// Parts of the side browser against fake pages, for what a real browser cannot be made to do on cue.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { App } from '../src/core/app.ts';
import { turnOffPreloading } from '../src/modules/browser/connections.ts';
import { createNavigationGuard } from '../src/modules/browser/guard.ts';
import { createTabs, type Tab } from '../src/modules/browser/tabs.ts';
import { tempDir } from './helpers.ts';

const never = () => new Promise<never>(() => {});
const app = { services: {} } as unknown as App;
/** The guard's time limit for the browser, short so a test does not wait out the real one. */
const fast = { cdpTimeoutMs: 100 };

/** A CDP session that answers the methods in `answers` and leaves every other call pending. */
function fakeSession(answers: Record<string, unknown>) {
  const handlers = new Map<string, (e: unknown) => void>();
  const sent: Array<{ method: string; params?: unknown }> = [];
  return {
    sent,
    emit: (event: string, e: unknown) => handlers.get(event)?.(e),
    on(event: string, fn: (e: unknown) => void) {
      handlers.set(event, fn);
    },
    send(method: string, params?: unknown) {
      sent.push({ method, params });
      return Object.hasOwn(answers, method) ? Promise.resolve(answers[method]) : never();
    },
    detach: () => Promise.resolve(),
  };
}

test('a desktop view whose browser does not answer fails the tool call instead of hanging it', async () => {
  const page = { url: () => 'about:blank', on() {}, context: () => ({ newCDPSession: never }) };
  const tab = { id: 't1', desktop: true, page } as unknown as Tab;
  let ran = false;
  const guard = createNavigationGuard(app, fast);
  await assert.rejects(
    guard.hold('s1', tab, async () => {
      ran = true;
    }),
    /did not answer/,
  );
  assert.equal(ran, false);
});

test('a page load the headless browser cannot place in time is cancelled, not left paused or let through', async () => {
  const browserSession = fakeSession({ 'Target.setDiscoverTargets': {}, 'Fetch.enable': {}, 'Fetch.failRequest': {} });
  const pageSession = fakeSession({ 'Target.getTargetInfo': { targetInfo: { targetId: 'T1' } } });
  const ctx = {
    browser: () => ({ newBrowserCDPSession: () => Promise.resolve(browserSession) }),
    newCDPSession: () => Promise.resolve(pageSession),
  };
  const page = { url: () => 'about:blank', context: () => ctx };
  const guard = createNavigationGuard(app, fast);
  await guard.hold('s1', { id: 'h1', desktop: false, page } as unknown as Tab, async () => {});
  browserSession.emit('Fetch.requestPaused', { requestId: 'r1', frameId: 'F9', request: { url: 'https://example.com/' } });
  await new Promise((r) => setTimeout(r, 300));
  const answers = browserSession.sent.filter((x) => x.method.startsWith('Fetch.') && x.method !== 'Fetch.enable');
  assert.deepEqual(answers, [{ method: 'Fetch.failRequest', params: { requestId: 'r1', errorReason: 'Aborted' } }]);
});

test('a headless browser that does not answer fails the tool call instead of hanging it', async () => {
  const ctx = { browser: () => ({ newBrowserCDPSession: never }) };
  const page = { url: () => 'about:blank', context: () => ctx };
  const guard = createNavigationGuard(app, fast);
  await assert.rejects(
    guard.hold('s1', { id: 'h1', desktop: false, page } as unknown as Tab, async () => {}),
    /did not answer/,
  );
});

test('a new headless tab reuses only the blank page the browser started with, and only once', async () => {
  const blank = (name: string) => ({ name, url: () => 'about:blank', isClosed: () => false, on() {} });
  const start = blank('start');
  const pages = [start];
  let made = 0;
  const ctx = {
    pages: () => pages,
    newPage: async () => blank(`new${++made}`),
  };
  const tabs = createTabs(app, async () => ctx as never, { watch() {} });
  const first = await tabs.newHeadless('a');
  assert.equal(first.page, start);
  // a window the first tab's page opened is blank as well, and still reachable from that page
  pages.push(blank('popup'));
  const names = [];
  for (const sid of ['a', 'b']) names.push(Reflect.get((await tabs.newHeadless(sid)).page, 'name'));
  assert.deepEqual(names, ['new1', 'new2']);
});

test('preloading is turned off in the headless profile, and the rest of its preferences are kept', () => {
  const prefsOf = (dir: string): unknown => JSON.parse(readFileSync(join(dir, 'Default', 'Preferences'), 'utf8'));
  const fresh = tempDir('profile');
  turnOffPreloading(fresh);
  assert.deepEqual(prefsOf(fresh), { net: { network_prediction_options: 2 } });

  const used = tempDir('profile');
  mkdirSync(join(used, 'Default'));
  writeFileSync(join(used, 'Default', 'Preferences'), JSON.stringify({ net: { network_prediction_options: 0, other: 1 }, theme: 'x' }));
  turnOffPreloading(used);
  assert.deepEqual(prefsOf(used), { net: { network_prediction_options: 2, other: 1 }, theme: 'x' });

  const broken = tempDir('profile');
  mkdirSync(join(broken, 'Default'));
  writeFileSync(join(broken, 'Default', 'Preferences'), '{not json');
  turnOffPreloading(broken);
  assert.deepEqual(prefsOf(broken), { net: { network_prediction_options: 2 } });
});
