// What the web app asks of the desktop bridge, against a recording stand-in for `window.ezaiDesktop`.
import { expect, type Page, test } from '@playwright/test';
import { hookSockets, login, startSession } from './helpers.ts';

type Call = { name: string; args: unknown[] };
type Recorded = Window & { __desktopCalls?: Call[] };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const calls: Call[] = [];
    const tabs = { active: 'tab1', tabs: [{ id: 'tab1', url: 'about:blank', title: '' }] };
    const record =
      <T>(name: string, result: T) =>
      (...args: unknown[]) => {
        calls.push({ name, args });
        return result;
      };
    Object.assign(window, {
      __desktopCalls: calls,
      ezaiDesktop: {
        version: 1,
        window: null,
        browser: {
          attach: record('attach', Promise.resolve({ ...tabs, tabId: 'tab1', targetId: 'target1', cdpPort: 1 })),
          bounds: record('bounds', undefined),
          nav: record('nav', Promise.resolve()),
          tabs: record('tabs', Promise.resolve(tabs)),
          newTab: record('newTab', Promise.resolve('tab2')),
          activate: record('activate', Promise.resolve()),
          closeTab: record('closeTab', Promise.resolve()),
          close: record('close', Promise.resolve()),
          onTabs: () => () => {},
          onState: () => () => {},
        },
      },
    });
  });
  await login(page);
});

const calls = (page: Page, name: string) =>
  page.evaluate((n) => ((window as Recorded).__desktopCalls ?? []).filter((c) => c.name === n).map((c) => c.args), name);
const lastBounds = async (page: Page) => (await calls(page, 'bounds')).at(-1)?.[1] as { x: number; width: number } | null | undefined;

/** Resolves once the frame after the next has started, so the view's placement scheduled by now has run. */
const frames = (page: Page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

/** Puts a toast on the stack the way the app does, without waiting for an event that raises one. */
const addToast = (page: Page, count = 1) =>
  page.evaluate((n) => {
    for (let i = 0; i < n; i++) {
      const toast = document.createElement('div');
      toast.dataset.part = 'toast';
      toast.textContent = 'The model was switched';
      document.querySelector('[data-part="toasts"]')?.append(toast);
    }
  }, count);
const rect = (page: Page, part: string) =>
  page.evaluate((p) => {
    const r = document.querySelector(`[data-part="${p}"]`)?.getBoundingClientRect();
    return r ? { left: r.left, right: r.right, width: r.width } : null;
  }, part);

test('a toast is shown beside the native browser view, not under it', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  await startSession(page, 'hello');
  await page.locator('[data-part="browser-toggle"]').click();
  await expect.poll(() => lastBounds(page)).toMatchObject({ width: expect.any(Number) });

  await addToast(page);
  const stage = await rect(page, 'browser-stage');
  if (!stage) throw new Error('no stage');
  await expect.poll(async () => (await rect(page, 'toast'))?.right ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(stage.left);
  expect((await rect(page, 'toast'))?.width).toBeGreaterThan(200);
  // the view stays on screen: the toast is not under it
  await frames(page);
  expect(await lastBounds(page)).toMatchObject({ x: stage.left });

  // without the pane the toasts go back to the corner
  await page.locator('[data-part="browser-close"]').click();
  await expect.poll(async () => (await rect(page, 'toast'))?.right ?? 0).toBeGreaterThan(1400 - 40);
});

test('a window too narrow to hold a toast beside the view hides the view while a toast is up', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  await startSession(page, 'hello');
  await page.locator('[data-part="browser-toggle"]').click();
  await expect.poll(() => lastBounds(page)).toMatchObject({ width: expect.any(Number) });
  // the pane takes all the room the chat can spare
  await page.locator('[data-part="pane-resizer"]').focus();
  await page.keyboard.press('End');
  await page.setViewportSize({ width: 560, height: 800 });
  await expect.poll(async () => (await rect(page, 'browser-stage'))?.left ?? 999).toBeLessThan(280);
  await expect.poll(() => lastBounds(page)).toMatchObject({ width: expect.any(Number) });

  // one toast fits above the view; a stack of them reaches over it
  await addToast(page);
  await frames(page);
  expect(await lastBounds(page)).not.toBeNull();
  await addToast(page, 4);
  await expect.poll(() => lastBounds(page)).toBeNull();
  await page.evaluate(() => document.querySelector('[data-part="toasts"]')?.replaceChildren());
  await expect.poll(() => lastBounds(page)).toMatchObject({ width: expect.any(Number) });
});

test('text that streams into the chat sends the app no new bounds', async ({ page }) => {
  await startSession(page, 'hello');
  await page.locator('[data-part="browser-toggle"]').click();
  await expect.poll(() => lastBounds(page)).toMatchObject({ width: expect.any(Number) });
  // the pane has settled once a couple of frames pass without new bounds
  await expect
    .poll(async () => {
      const n = (await calls(page, 'bounds')).length;
      await frames(page);
      return (await calls(page, 'bounds')).length === n;
    })
    .toBe(true);
  const before = (await calls(page, 'bounds')).length;

  const input = page.locator('[data-part="composer-input"]');
  await input.fill('[slow] a reply that arrives in pieces');
  await input.press('Enter');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('a reply that arrives in pieces', { timeout: 10_000 });
  await expect(page.locator('[data-part="composer-send"]')).toHaveAttribute('data-mode', 'send', { timeout: 10_000 });
  expect((await calls(page, 'bounds')).length).toBe(before);

  // a menu over the view still hides it, and closing the menu brings it back
  await page.locator('[data-part="session-actions"]').click();
  await expect.poll(() => lastBounds(page)).toBeNull();
  await page.keyboard.press('Escape');
  await expect.poll(() => lastBounds(page)).toMatchObject({ width: expect.any(Number) });
});

test('deleting a session tells the desktop app to drop the browser views of that session', async ({ page }) => {
  await startSession(page, 'hello');
  const sid = decodeURIComponent(/#\/s\/([^/?]+)/.exec(page.url())?.[1] ?? '');
  expect(await calls(page, 'close')).toEqual([]);
  await page.locator('[data-part="session-actions"]').click();
  await page.locator('[data-part="session-menu"] button', { hasText: /delete/i }).click();
  await page.locator('[data-part="dialog-confirm"]').click();
  await expect.poll(() => calls(page, 'close')).toEqual([[sid]]);
});

test('a bind the daemon no longer has a session or tab for stays quiet; other failures are shown', async ({ page }) => {
  // the daemon's answer to browser.bind is made up in the page
  await page.addInitScript(() => {
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      override send(data: Parameters<WebSocket['send']>[0]) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        if (frame?.op !== 'browser.bind') return super.send(data);
        const code = (window as unknown as { bindCode: string }).bindCode;
        const reply = { id: frame.id, ok: false, error: { code, message: `bind ${code}` } };
        setTimeout(() => {
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) }));
          Object.assign(window, { bindsAnswered: ((window as unknown as { bindsAnswered?: number }).bindsAnswered ?? 0) + 1 });
        });
      }
    };
  });
  for (const [code, shown] of [
    ['not_found', ''],
    ['unavailable', /bind unavailable/],
  ] as const) {
    await page.addInitScript((c) => Object.assign(window, { bindCode: c }), code);
    await page.reload();
    await startSession(page, `bind ${code}`);
    await page.locator('[data-part="browser-toggle"]').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { bindsAnswered?: number }).bindsAnswered ?? 0)).toBeGreaterThan(0);
    await expect(page.locator('[data-part="browser-error"]')).toHaveText(shown);
  }
});

test('a failed bind offers Retry and is tried again by itself; a later bind clears the error', async ({ page }) => {
  // the daemon's answers to browser.bind are made up in the page, in the order of `bindReplies`
  await page.addInitScript(() => {
    type W = { bindReplies: string[]; bindDelay: number; binds: number };
    const w = window as unknown as W;
    Object.assign(w, { bindReplies: ['unavailable', 'unavailable'], bindDelay: 0, binds: 0 });
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      override send(data: Parameters<WebSocket['send']>[0]) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        if (frame?.op !== 'browser.bind') return super.send(data);
        w.binds++;
        const code = w.bindReplies.shift() ?? 'ok';
        const reply =
          code === 'ok'
            ? { id: frame.id, ok: true, result: { url: 'about:blank', tabId: 'tab1' } }
            : { id: frame.id, ok: false, error: { code, message: 'desktop app not reachable over CDP' } };
        setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })), w.bindDelay);
      }
    };
  });
  const binds = () => page.evaluate(() => (window as unknown as { binds: number }).binds);
  await page.reload();
  await startSession(page, 'bind retry');
  await page.locator('[data-part="browser-toggle"]').click();
  const err = page.locator('[data-part="browser-error"]');
  const link = page.locator('[data-part="browser-link"]');
  const retry = page.locator('[data-part="browser-retry"]');
  await expect(err).toHaveText(/not reachable over CDP/);
  await expect(retry).toBeVisible();
  expect(await binds()).toBe(1);

  // Retry: fails again, then a slow bind shows that it is connecting, and its success clears the error
  await retry.click();
  await expect.poll(binds).toBe(2);
  await expect(err).toHaveText(/not reachable over CDP/);
  await page.evaluate(() => Object.assign(window, { bindDelay: 1_500 }));
  await retry.click();
  await expect(page.locator('[data-part="browser-link-state"]')).toHaveText('Connecting…');
  await expect(retry).toBeHidden();
  await expect(err).toBeHidden();
  await expect(err).toHaveText('');
  await expect(link).toBeHidden();
  expect(await binds()).toBe(3);

  // without a click the pane tries again by itself
  await page.evaluate(() => Object.assign(window, { bindDelay: 0, bindReplies: ['unavailable'] }));
  await page.locator('[data-part="browser-close"]').click();
  await page.locator('[data-part="browser-toggle"]').click();
  await expect(err).toHaveText(/not reachable over CDP/);
  await expect(err).toHaveText('', { timeout: 10_000 });
  await expect(link).toBeHidden();
  expect(await binds()).toBe(5);

  // reopening the pane binds again
  await page.evaluate(() => Object.assign(window, { bindReplies: ['unavailable'] }));
  await page.locator('[data-part="browser-close"]').click();
  await page.locator('[data-part="browser-toggle"]').click();
  await expect(err).toHaveText(/not reachable over CDP/);
  await page.locator('[data-part="browser-close"]').click();
  await page.locator('[data-part="browser-toggle"]').click();
  await expect(err).toHaveText('');
  await expect.poll(binds).toBe(7);
});

test('a view not found while its bind waits, but changed meanwhile, is bound once more', async ({ page }) => {
  // a view held in a dialog: the daemon answers not_found only after the tab already changed
  await page.addInitScript(() => {
    type W = { bindReplies: string[]; binds: number; tabsListener?: (info: unknown) => void };
    const w = window as unknown as W & { ezaiDesktop: { browser: { onTabs: (cb: (info: unknown) => void) => () => void } } };
    Object.assign(w, { bindReplies: ['not_found'], binds: 0 });
    w.ezaiDesktop.browser.onTabs = (cb) => {
      w.tabsListener = cb;
      return () => {};
    };
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      override send(data: Parameters<WebSocket['send']>[0]) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        if (frame?.op !== 'browser.bind') return super.send(data);
        w.binds++;
        const code = w.bindReplies.shift() ?? 'ok';
        const reply =
          code === 'ok'
            ? { id: frame.id, ok: true, result: { url: 'about:blank', tabId: 'tab1' } }
            : { id: frame.id, ok: false, error: { code, message: 'desktop browser view not found' } };
        setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })), 1_000);
      }
    };
  });
  const binds = () => page.evaluate(() => (window as unknown as { binds: number }).binds);
  await page.reload();
  await startSession(page, 'held view');
  const sid = (await page.evaluate(() => location.hash)).replace('#/s/', '');
  await page.locator('[data-part="browser-toggle"]').click();
  await expect.poll(binds).toBe(1);
  await page.evaluate((s) => {
    const w = window as unknown as { tabsListener?: (info: unknown) => void };
    w.tabsListener?.({ sid: s, active: 'tab1', tabs: [{ id: 'tab1', url: 'about:blank', title: 'answer true' }] });
  }, sid);
  await expect.poll(binds).toBe(2);
  await expect(page.locator('[data-part="browser-error"]')).toHaveText('');
});

test('a tab closed after its bind failed, or while it failed, loses its error and is not tried again', async ({ page }) => {
  await page.addInitScript(() => {
    type W = { bindReplies: string[]; bindDelay: number; replies: number; tabsListener?: (info: unknown) => void };
    const w = window as unknown as W & { ezaiDesktop: { browser: { onTabs: (cb: (info: unknown) => void) => () => void } } };
    Object.assign(w, { bindReplies: ['unavailable'], bindDelay: 0, replies: 0 });
    w.ezaiDesktop.browser.onTabs = (cb) => {
      w.tabsListener = cb;
      return () => {};
    };
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      override send(data: Parameters<WebSocket['send']>[0]) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        if (frame?.op !== 'browser.bind') return super.send(data);
        const code = w.bindReplies.shift() ?? 'ok';
        const reply =
          code === 'ok'
            ? { id: frame.id, ok: true, result: { url: 'about:blank', tabId: frame.params.tabId } }
            : { id: frame.id, ok: false, error: { code, message: 'desktop app not reachable over CDP' } };
        setTimeout(() => {
          w.replies++;
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) }));
        }, w.bindDelay);
      }
    };
  });
  await page.clock.install();
  await page.reload();
  await startSession(page, 'closed tab');
  const sid = (await page.evaluate(() => location.hash)).replace('#/s/', '');
  const showTabs = (ids: string[]) =>
    page.evaluate(
      ({ sid, ids }) => {
        const w = window as unknown as { tabsListener?: (info: unknown) => void };
        w.tabsListener?.({ sid, active: ids[0], tabs: ids.map((id) => ({ id, url: 'about:blank', title: id })) });
      },
      { sid, ids },
    );
  const replies = () => page.evaluate(() => (window as unknown as { replies: number }).replies);
  const attaches = async (tab: string) => (await calls(page, 'attach')).filter((a) => a[1] === tab).length;
  const err = page.locator('[data-part="browser-error"]');
  const link = page.locator('[data-part="browser-link"]');
  await page.locator('[data-part="browser-toggle"]').click();
  await expect(err).toHaveText(/not reachable over CDP/);
  await expect(link).toBeVisible();

  // closed after the failure, with the rebind timer held so only setTabs can clear the error
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 500);
  const tab1 = await attaches('tab1');
  await showTabs(['tab2']);
  await page.clock.runFor(100);
  await expect(err).toHaveText('');
  await expect(link).toBeHidden();
  await page.clock.fastForward(60_000);
  await expect.poll(() => attaches('tab2')).toBe(1);
  expect(await attaches('tab1')).toBe(tab1);

  // closed while its bind was on its way, which then failed
  await page.evaluate(() => Object.assign(window, { bindReplies: ['unavailable'], bindDelay: 1_000 }));
  await showTabs(['tab2', 'tab3']);
  await expect.poll(() => attaches('tab3')).toBe(1);
  const before = await replies();
  await showTabs(['tab2']);
  await page.clock.runFor(1_000);
  await expect.poll(replies).toBe(before + 1);
  await expect(link).toBeHidden();
  await expect(err).toHaveText('');
  await page.clock.fastForward(60_000);
  await page.clock.runFor(1_000);
  expect(await attaches('tab3')).toBe(1);
  await expect(link).toBeHidden();
});

test('after a first attach that failed, a reconnect attaches again at once', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __desktopCalls: Call[]; ezaiDesktop: { browser: { attach: (...a: unknown[]) => Promise<unknown> } } };
    const tabs = { active: 'tab1', tabs: [{ id: 'tab1', url: 'about:blank', title: '' }] };
    let first = true;
    w.ezaiDesktop.browser.attach = (...args) => {
      w.__desktopCalls.push({ name: 'attach', args });
      if (first && args.length === 1) {
        first = false;
        return Promise.reject(new Error('the window is not ready'));
      }
      return Promise.resolve({ ...tabs, tabId: 'tab1', targetId: 'target1', cdpPort: 1 });
    };
  });
  await page.clock.install();
  await hookSockets(page);
  await startSession(page, 'attach again');
  await page.locator('[data-part="browser-toggle"]').click();
  const starts = async () => (await calls(page, 'attach')).filter((a) => a.length === 1).length;
  await expect.poll(starts).toBe(1);
  await expect(page.locator('[data-part="browser-link"]')).toBeVisible();
  // from here on only the reconnect's own timer runs, not the pane's next try
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 500);
  type Hooked = { __e2eSockets: { sockets: WebSocket[] } };
  await page.evaluate(() => (window as unknown as Hooked).__e2eSockets.sockets.at(-1)?.close());
  // the app sets its timer for the next connection when it hears of the close
  await expect.poll(() => page.evaluate(() => (window as unknown as Hooked).__e2eSockets.sockets.at(-1)?.readyState)).toBe(3);
  await page.clock.runFor(1_000);
  await expect.poll(starts).toBe(2);
  expect(await calls(page, 'tabs')).toEqual([]);
});

test('with its own window frame, a toast over the header takes the click instead of moving the window', async ({ page }) => {
  await startSession(page, 'toast over header');
  await page.evaluate(() => {
    document.documentElement.dataset.chrome = 'own';
  });
  await addToast(page);
  const region = (sel: string) =>
    page
      .locator(sel)
      .first()
      .evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region') || getComputedStyle(el).getPropertyValue('app-region'));
  expect(await region('[data-part="header"]')).toBe('drag');
  expect(await region('[data-part="toast"]')).toBe('no-drag');
});
