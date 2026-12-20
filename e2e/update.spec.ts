// The e2e daemon runs a scripted checkout that is 2 commits behind (e2e/start-daemon.ts); no real git or npm runs.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { OLLAMA_STUB_URL } from './env.ts';
import { dropSocket, e2eInfo, hookSockets, login, sentCount, startSession } from './helpers.ts';

const resetUpdate = () => fetch(`${OLLAMA_STUB_URL}/__ctl`, { method: 'POST', body: JSON.stringify({ resetUpdate: true }) });

test.beforeEach(async ({ page }) => {
  await resetUpdate();
  await login(page);
});
test.afterEach(resetUpdate);

test('update: the button sits right above Settings; checking lists what is new and badges the button', async ({ page }) => {
  const button = page.locator('[data-part="nav-update"]');
  await expect(button).toBeVisible();
  const order = await page
    .locator('[data-part="nav"] > [data-part="nav-link"], [data-part="nav"] > [data-part="nav-update"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('href') ?? el.getAttribute('data-part')));
  expect(order.slice(-2)).toEqual(['nav-update', '#/settings']);

  await button.click();
  const panel = page.locator('[data-part="update-panel"]');
  await expect(panel).toBeVisible();
  // the focus moves into the panel, onto its first button once that can be used
  await expect(panel.locator('[data-part="update-check"]')).toBeFocused();
  const [b, p, view] = [await button.boundingBox(), await panel.boundingBox(), page.viewportSize()];
  if (!b || !p || !view) throw new Error('no boxes');
  expect(p.x).toBeGreaterThanOrEqual(b.x + b.width);
  expect(Math.abs(p.y + p.height - (b.y + b.height))).toBeLessThanOrEqual(1);
  expect(p.y).toBeGreaterThanOrEqual(0);
  await expect(panel.locator('[data-part="update-apply"]')).toBeHidden();
  await expect(panel.locator('[data-part="update-commit"]')).toHaveCount(0);

  await panel.locator('[data-part="update-check"]').click();
  await expect(panel.locator('[data-part="update-commit"]')).toHaveText([/Show the update panel/, /Fix the sidebar badge/]);
  await expect(panel.locator('[data-part="update-status"]')).toContainText('2');
  await expect(panel.locator('[data-part="update-apply"]')).toBeVisible();
  await expect(page.locator('[data-part="nav-update-badge"]')).toHaveText('2');
  await expect(panel.locator('[data-part="update-error"]')).toBeHidden();

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(button).toBeFocused();
  await page.reload();
  await expect(page.locator('[data-part="nav-update-badge"]')).toHaveText('2');
});

test('update: one button installs it, the steps are shown, and the page reloads on the new version', async ({ page }) => {
  await page.locator('[data-part="nav-update"]').click();
  const panel = page.locator('[data-part="update-panel"]');
  await panel.locator('[data-part="update-check"]').click();
  await expect(panel.locator('[data-part="update-apply"]')).toBeVisible();

  // only a reload removes this mark
  await page.evaluate(() => document.body.setAttribute('data-before-update', '1'));
  // the console outlives the reload, so the panel's lines are logged there
  const phases: string[] = [];
  page.on('console', (m) => {
    if (m.text().startsWith('phase: ')) phases.push(m.text());
  });
  await page.evaluate(() => {
    const line = document.querySelector('[data-part="update-status"]');
    if (!line) throw new Error('no status line');
    new MutationObserver(() => console.log(`phase: ${line.textContent}`)).observe(line, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  await panel.locator('[data-part="update-apply"]').click();
  await expect(panel.locator('[data-part="update-status"]')).toHaveAttribute('data-state', 'applying');
  await expect(panel.locator('[data-part="update-apply"]')).toBeHidden();
  await expect(panel.locator('[data-part="update-check"]')).toBeDisabled();

  await expect(page.locator('body[data-before-update]')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('[data-part="app"]')).toBeVisible();
  await expect.poll(() => new Set(phases).size).toBeGreaterThanOrEqual(3);

  await expect(page.locator('[data-part="nav-update-badge"]')).toBeHidden();
  await page.locator('[data-part="nav-update"]').click();
  await expect(panel.locator('[data-part="update-last"]')).toBeVisible();
  await expect(panel.locator('[data-part="update-apply"]')).toBeHidden();
  await expect(panel.locator('[data-part="update-commit"]')).toHaveCount(0);
});

test('update: a page without the panel open reloads too when another client installs the update', async ({ page, browser }) => {
  await page.evaluate(() => document.body.setAttribute('data-before-update', '1'));
  const other = await browser.newPage();
  await login(other);
  await other.locator('[data-part="nav-update"]').click();
  await other.locator('[data-part="update-check"]').click();
  await other.locator('[data-part="update-apply"]').click();
  await expect(page.locator('body[data-before-update]')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('[data-part="app"]')).toBeVisible();
  await other.close();
});

test('update: the reload after an update keeps text that was typed in a file and not saved', async ({ page, browser }) => {
  const file = join(e2eInfo().work, 'update-draft.txt');
  writeFileSync(file, 'on disk');
  await startSession(page, 'look at `update-draft.txt`');
  await page.locator('[data-part="message-assistant"] code[data-file="update-draft.txt"]').click();
  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  await expect(ta).toHaveValue('on disk');
  await ta.focus();
  await page.keyboard.press('ControlOrMeta+End');
  // typed right before the update lands, before the pause that stores a draft has passed
  await page.evaluate(() => document.body.setAttribute('data-before-update', '1'));
  let asked = 0;
  page.on('dialog', (d) => {
    asked += 1;
    d.accept().catch(() => {});
  });

  const other = await browser.newPage();
  await login(other);
  await other.locator('[data-part="nav-update"]').click();
  await other.locator('[data-part="update-check"]').click();
  await other.locator('[data-part="update-apply"]').click();
  await page.keyboard.type(' plus unsaved work');

  await expect(page.locator('body[data-before-update]')).toHaveCount(0, { timeout: 10_000 });
  await expect(ta).toHaveValue('on disk plus unsaved work');
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"]')).toHaveAttribute('data-dirty', 'true');
  expect(asked).toBe(0);
  expect(readFileSync(file, 'utf8')).toBe('on disk');
  await pane.locator('[data-part="editor-save"]').click();
  await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'false');
  expect(readFileSync(file, 'utf8')).toBe('on disk plus unsaved work');
  await other.close();
});

test('update: after an update of the daemon alone the page carries on once it is back', async ({ page }) => {
  await page.addInitScript(() => {
    const data = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data')?.get as () => unknown;
    Object.defineProperty(MessageEvent.prototype, 'data', {
      get() {
        const d = data.call(this);
        const rev = (window as unknown as { __e2eRev?: string }).__e2eRev;
        return rev && typeof d === 'string' ? d.replace(/"rev":("[^"]*"|null)/, `"rev":"${rev}"`) : d;
      },
    });
  });
  await hookSockets(page);
  await page.evaluate(() => {
    Object.assign(window, { __e2eRev: 'next' });
    const ws = (window as unknown as { __e2eSockets: { sockets: WebSocket[] } }).__e2eSockets.sockets.at(-1);
    const frame = { ev: 'update.applied', rev: 'next', web: false, desktop: false, daemon: true };
    ws?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
  });
  for (let i = 0; i < 2; i++) {
    const before = await sentCount(page, '"op":"sessions.list"');
    await dropSocket(page);
    await expect.poll(() => sentCount(page, '"op":"sessions.list"')).toBeGreaterThan(before);
  }
  await expect(page.locator('[data-part="app"]')).toBeVisible();
});
