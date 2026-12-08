// What the web app asks of the desktop bridge, against a recording stand-in for `window.ezaiDesktop`.
import { expect, type Page, test } from '@playwright/test';
import { login, startSession } from './helpers.ts';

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
  await page.waitForTimeout(100);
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
  await page.waitForTimeout(100);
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
  await page.waitForTimeout(300);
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
        setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })));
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
    await expect.poll(() => calls(page, 'attach')).not.toEqual([]);
    await page.waitForTimeout(300);
    await expect(page.locator('[data-part="browser-error"]')).toHaveText(shown);
  }
});
