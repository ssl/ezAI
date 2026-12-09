import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { choose, e2eInfo, login, setFolder } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('paste an image in the composer: thumbnail, sent with the message, shown in the bubble', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill('hello');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  const ta = page.locator('[data-part="composer-input"]');
  await expect(page.locator('[data-part="md"]').last()).toContainText('Echo: hello', { timeout: 10_000 });
  await expect(page.locator('[data-part="composer-send"]')).toHaveAttribute('data-mode', 'send', { timeout: 10_000 });
  await ta.evaluate((el, b64) => {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([u], 'p.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG);
  await expect(page.locator('[data-part="composer-image"]')).toHaveCount(1);
  await expect(page.locator('[data-part="composer-send"]')).toBeEnabled();
  await ta.fill('look');
  await page.locator('[data-part="composer-send"]').click();
  await expect(page.locator('[data-part="composer-image"]')).toHaveCount(0);
  await expect(page.locator('[data-part="message-user"] [data-part="message-image"]')).toHaveCount(1);
  await page.locator('[data-part="message-image"]').click();
  await expect(page.locator('[data-part="lightbox"]')).toBeVisible(); // the desktop browser view hides while it is open
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-part="lightbox"]')).toHaveCount(0);

  // from the keyboard: the image opens a modal dialog that keeps the focus and gives it back
  const image = page.locator('[data-part="message-image"]');
  await image.focus();
  await page.keyboard.press('Enter');
  const lightbox = page.getByRole('dialog', { name: 'Image' });
  await expect(lightbox).toHaveAttribute('aria-modal', 'true');
  const shut = page.locator('[data-part="lightbox-close"]');
  await expect(shut).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(shut).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(shut).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);
  await expect(image).toBeFocused();
  await page.keyboard.press(' ');
  await expect(shut).toBeFocused();
  await shut.click();
  await expect(lightbox).toHaveCount(0);
  await expect(image).toBeFocused();
  await expect(page.locator('[data-part="md"]').last()).toContainText('Echo: look [1 image]', { timeout: 10_000 });
});

test('new chat screen: paste an image and start with it (no text needed)', async ({ page }) => {
  await page.evaluate(() => {
    const revoke = URL.revokeObjectURL.bind(URL);
    Object.assign(window, { revoked: 0 });
    URL.revokeObjectURL = (url) => {
      (window as unknown as { revoked: number }).revoked++;
      revoke(url);
    };
  });
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').evaluate((el, b64) => {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([u], 'p.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG);
  await expect(page.locator('[data-part="composer-image"]')).toHaveCount(1);
  await expect(page.locator('[data-part="ns-submit"]')).toBeEnabled();
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.locator('[data-part="message-user"] [data-part="message-image"]')).toHaveCount(1);
  await expect(page.locator('[data-part="md"]').last()).toContainText('[1 image]', { timeout: 10_000 });
  // the preview of the sent image is freed
  expect(await page.evaluate(() => (window as unknown as { revoked: number }).revoked)).toBe(1);
});

test('slash menu: commands, /clear opens a new chat; @ finds files', async ({ page }) => {
  // the daemon caches a folder's file listing for a few seconds, so a shared folder could be stale
  const cwd = join(e2eInfo().work, 'at-search');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'notes-at.md'), '# notes\n');
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, cwd);
  await page.locator('[data-part="ns-prompt"]').fill('hello');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  const ta = page.locator('[data-part="composer-input"]');
  await ta.fill('/');
  await expect(page.locator('[data-part="suggest-item"]', { hasText: '/export' })).toBeVisible();
  await expect(page.locator('[data-part="suggest-item"]', { hasText: '/goal' })).toBeVisible();
  // the focus stays in the field, so the field names the list and the row the arrows are on
  const list = page.locator('[data-part="suggest"]');
  await expect(list).toHaveRole('listbox');
  await expect(ta).toHaveAttribute('aria-controls', (await list.getAttribute('id')) ?? 'no id');
  const onRow = async () => page.locator(`[id="${await ta.getAttribute('aria-activedescendant')}"]`);
  await expect(await onRow()).toHaveAttribute('aria-selected', 'true');
  const first = await (await onRow()).textContent();
  await ta.press('ArrowDown');
  await expect(await onRow()).toHaveAttribute('aria-selected', 'true');
  expect(await (await onRow()).textContent()).not.toBe(first);
  await expect(page.locator('[data-part="suggest-item"][aria-selected="true"]')).toHaveCount(1);
  await expect(page.locator('[data-part="suggest"] button')).toHaveCount(0);
  await ta.press('Escape');
  await expect(ta).not.toHaveAttribute('aria-activedescendant', /.*/);
  await ta.fill('/model');
  await expect(page.locator('[data-part="suggest-item"]')).toHaveCount(1);
  await ta.fill('/help');
  await ta.press('Enter');
  await expect(page.locator('[data-part="session-note"][data-tone="info"]')).toContainText('/clear');
  await ta.fill('look at @notes');
  await expect(page.locator('[data-part="suggest-item"]')).toHaveText(['notes-at.md']);
  await ta.fill('look at @no-such-file');
  await expect(page.locator('[data-part="suggest"]')).toBeHidden();
  await ta.fill('look at @notes');
  await expect(page.locator('[data-part="suggest-item"]')).toHaveCount(1);
  await ta.press('Tab');
  await expect(ta).toHaveValue('look at @notes-at.md ');
  await expect(page.locator('[data-part="suggest"]')).toBeHidden();
  await ta.fill('/clear');
  await ta.press('Enter');
  await expect(page).toHaveURL(/#\/new/);
});

test('new chat screen: Enter picks the highlighted suggestion before it sends', async ({ page }) => {
  const created: string[] = [];
  page.on('websocket', (ws) =>
    ws.on('framesent', (f) => {
      if (String(f.payload).includes('"sessions.create"')) created.push(String(f.payload));
    }),
  );
  await page.goto('/#/new');
  await page.reload(); // a new socket, so the listener sees its frames
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  const ta = page.locator('[data-part="ns-prompt"]');
  await ta.pressSequentially('/com');
  await expect(page.locator('[data-part="suggest-item"]', { hasText: '/compact' })).toBeVisible();
  await ta.press('Enter');
  await expect(ta).toHaveValue(/^\/compact/);
  await expect(page.locator('[data-part="suggest"]')).toBeHidden();
  // the second Enter sends; frames go out in order, so a create from the first Enter would come first
  await ta.press('Enter');
  await expect(page).toHaveURL(/#\/s\//);
  await expect.poll(() => created.length).toBeGreaterThan(0);
  expect(created.map((f) => JSON.parse(f).params.prompt)).toEqual(['/compact']);
});

test('new chat screen: the field that lost and got back the focus keeps its suggestions', async ({ page }) => {
  await page.clock.install();
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  const ta = page.locator('[data-part="ns-prompt"]');
  // the blur's timer runs only when the test says so, after the suggestions are up
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 500);
  await ta.focus();
  await ta.blur();
  await ta.focus();
  await ta.pressSequentially('/com');
  const item = page.locator('[data-part="suggest-item"]', { hasText: '/compact' });
  await expect(item).toBeVisible();
  await page.clock.runFor(1_000);
  await expect(item).toBeVisible();
  await ta.press('Enter');
  await expect(ta).toHaveValue(/^\/compact/);
  await expect(page).toHaveURL(/#\/new/);
});

test('new chat screen: custom commands show on the first slash', async ({ page }) => {
  const cwd = join(e2eInfo().work, 'first-slash');
  mkdirSync(join(cwd, '.claude', 'commands'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'commands', 'shipit.md'), '---\ndescription: Ship it\n---\nShip.\n');
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, cwd);
  // a fresh screen restores the folder and account from the last choices
  let listed = false;
  page.on('websocket', (ws) =>
    ws.on('framereceived', (f) => {
      if (String(f.payload).includes('"shipit"')) listed = true;
    }),
  );
  await page.reload();
  await expect(page.locator('[data-part="ns-cwd"]')).toHaveAttribute('data-value', cwd);
  await expect.poll(() => listed).toBe(true);
  await page.locator('[data-part="ns-prompt"]').pressSequentially('/');
  await expect(page.locator('[data-part="suggest-item"]', { hasText: '/shipit' })).toBeVisible();
});

test('unsent text stays in its field when you leave a session or the new-session screen and come back', async ({ page }) => {
  await page.goto('/#/new');
  await page.locator('[data-part="ns-prompt"]').fill('half a thought');
  await page.goto('/#/accounts');
  await page.goto('/#/new');
  await expect(page.locator('[data-part="ns-prompt"]')).toHaveValue('half a thought');

  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill('drafts');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  const session = page.url();
  await page.goto('/#/new');
  // what was sent is not kept as a draft
  await expect(page.locator('[data-part="ns-prompt"]')).toHaveValue('');

  await page.goto(session);
  const ta = page.locator('[data-part="composer-input"]');
  await ta.fill('reply in progress');
  await page.goto('/#/accounts');
  await page.goto(session);
  await expect(ta).toHaveValue('reply in progress');
  await expect(page.locator('[data-part="composer-send"]')).toBeEnabled();
  await ta.press('Enter');
  await page.goto('/#/accounts');
  await page.goto(session);
  await expect(ta).toHaveValue('');
});

test('a turn stops only on purpose: not by Escape, not by a second tap right after a send', async ({ page }) => {
  await page.addInitScript(() => {
    const ops: string[] = [];
    Object.assign(window, { __ops: ops });
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      override send(data: Parameters<WebSocket['send']>[0]) {
        if (typeof data === 'string') ops.push(JSON.parse(data).op);
        super.send(data);
      }
    };
  });
  const interrupts = () =>
    page.evaluate(() => (window as unknown as { __ops: string[] }).__ops.filter((op) => op === 'sessions.interrupt').length);
  await page.clock.install();
  await page.reload();
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill('[long] keep going');
  await page.locator('[data-part="ns-submit"]').click();
  const ta = page.locator('[data-part="composer-input"]');
  const send = page.locator('[data-part="composer-send"]');
  await expect(send).toHaveAttribute('data-mode', 'stop');
  await ta.press('Escape');
  // the page's clock moves only when the test says so, however slow the machine
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 500);
  await ta.fill('and this');
  await send.click();
  await expect(send).toHaveAttribute('data-mode', 'stop');
  await send.click();
  expect(await interrupts()).toBe(0);
  await page.clock.runFor(999);
  await send.click();
  expect(await interrupts()).toBe(0);
  await page.clock.runFor(1);
  await send.click();
  await expect.poll(interrupts).toBe(1);
});
