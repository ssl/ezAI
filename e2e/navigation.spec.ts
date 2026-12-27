// The address bar and the history of the tab.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { e2eInfo, login, startSession } from './helpers.ts';

test('Back with unsaved text asks; after a no, Back still leads to the page before and Forward to the page after', async ({ page }) => {
  await login(page);
  writeFileSync(join(e2eInfo().work, 'history-leave.txt'), 'on disk');
  await startSession(page, 'look at `history-leave.txt`');
  const session = page.url();
  await page.locator('[data-part="message-assistant"] code[data-file="history-leave.txt"]').click();
  const ta = page.locator('[data-part="side-pane"] [data-part="editor-textarea"]');
  await expect(ta).toHaveValue('on disk');
  await ta.fill('typed, not saved');

  const dialog = page.locator('[data-part="session-dialog"]');
  await page.goBack();
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(session);
  await dialog.locator('[data-part="session-dialog-actions"] button:not([data-part="dialog-confirm"])').click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(session);
  await expect(ta).toHaveValue('typed, not saved');

  await page.goBack();
  await dialog.locator('[data-part="dialog-confirm"]').click();
  await expect(page).toHaveURL(/#\/new$/);
  await expect(page.locator('[data-part="ns-prompt"]')).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(session);
  await expect(page.locator('[data-part="composer-input"]')).toBeVisible();
});

test('a link that carries the token opens the page it names, and the token leaves the address', async ({ page }) => {
  await login(page);
  await page.evaluate(() => localStorage.clear());
  await page.goto('about:blank');
  await page.goto(`/#/settings?token=${e2eInfo().token}`);
  await expect(page.locator('[data-part="settings-theme"]')).toBeVisible();
  await expect(page).toHaveURL(/#\/settings$/);
  expect(await page.evaluate(() => history.state?.ezAt)).toBe(0);
});

test('the rail shows every screen, Settings included, in a low window', async ({ page }) => {
  await login(page);
  for (const height of [900, 720, 560]) {
    await page.setViewportSize({ width: 1280, height });
    await expect(page.locator('[data-part="nav-link"][href="#/settings"]')).toBeInViewport({ ratio: 1 });
  }
});
