import { expect, test } from '@playwright/test';
import { choose, e2eInfo, login, startSession } from './helpers.ts';

test.describe('login', () => {
  test('token link logs in', async ({ page }) => {
    await login(page);
    await expect(page.locator('[data-part="sidebar"]')).toBeVisible();
    await expect(page).not.toHaveURL(/token=/);
  });

  test('login form accepts the token', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('[data-part="login"]')).toBeVisible();
    await page.locator('#token').fill(e2eInfo().token);
    await page.locator('[data-part="login"] button[type="submit"]').click();
    await expect(page.locator('[data-part="app"]')).toBeVisible();
  });

  test('a token link the daemon refuses leaves the stored token in place', async ({ page }) => {
    await login(page);
    await expect(page.locator('[data-part="sidebar"]')).toBeVisible();
    await page.goto('/#token=planted-by-a-site');
    await page.reload();
    await expect(page.locator('[data-part="sidebar"]')).toBeVisible();
    await expect(page).not.toHaveURL(/token=/);
    expect(await page.evaluate(() => localStorage.getItem('ezai:token'))).toBe(e2eInfo().token);
  });

  test('wrong token shows an error', async ({ page }) => {
    await page.goto('/');
    await page.locator('#token').fill('definitely-wrong');
    await page.locator('[data-part="login"] button[type="submit"]').click();
    await expect(page.locator('[data-part="login-error"]')).toHaveText(/isn't valid/i);
    await expect(page.locator('[data-part="app"]')).toHaveCount(0);
  });
});

test.describe('sessions', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('create code session and see streamed echo', async ({ page }) => {
    await startSession(page, 'hello world');
    await expect(page.locator('[data-part="message"][data-role="user"]')).toContainText('hello world');
    await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hello world');
    await expect(page.locator('[data-part="working"]')).toHaveCount(0);
    await expect(page.locator('[data-part="session-item"]').first()).toBeVisible();
  });

  test('approval flow: allow then Done.', async ({ page }) => {
    await startSession(page, 'run [tool] please');
    const approval = page.locator('[data-part="approval"]');
    await expect(approval).toBeVisible();
    await approval.locator('[data-action="allow"]').click();
    await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Done.');
    await expect(page.locator('[data-part="tool-call"]')).toBeVisible();
  });

  test('approval flow: deny', async ({ page }) => {
    await startSession(page, 'run [tool] please');
    const approval = page.locator('[data-part="approval"]');
    await expect(approval).toBeVisible();
    await approval.locator('[data-action="deny"]').click();
    await expect(approval).toHaveAttribute('data-state', 'denied');
    await expect(page.locator('[data-part="message-assistant"]', { hasText: 'Done.' })).toHaveCount(0);
  });

  test('limit banner and transfer to another account', async ({ page }) => {
    await startSession(page, 'trigger [limit]');
    const banner = page.locator('[data-part="limit-banner"]');
    await expect(banner).toBeVisible();
    const before = page.url();
    await banner.locator('[data-action="transfer"]').click();
    await page.locator('[data-part="session-dialog"] [data-part="session-pick"] >> text=Work').click();
    await page.locator('[data-part="dialog-confirm"]').click();
    await expect(page.locator('[data-part="session-profile"]')).toContainText('Work');
    await expect(page).toHaveURL(before); // the same session moved, no copy
    await expect(banner).toHaveCount(0);
    await expect(page.locator('[data-part="session-note"]').last()).toContainText('Personal → Work');
  });
});

test.describe('settings', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test('theme switch to default-light', async ({ page }) => {
    await page.goto('/#/settings');
    await choose(page, 'settings-theme', 'default-light');
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
  });

  test('language switch to nl and back to en', async ({ page }) => {
    await page.goto('/#/settings');
    await choose(page, 'settings-language', 'nl');
    await expect(page.locator('[data-part="settings-language"]')).toHaveAttribute('data-value', 'nl');
    await expect(page.locator('[data-part="nav-link"]', { hasText: 'Instellingen' })).toBeVisible();
    await choose(page, 'settings-language', 'en');
    await expect(page.locator('[data-part="nav-link"]', { hasText: 'Settings' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  });
});

test.describe('mobile', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('drawer opens and composer is usable', async ({ page }) => {
    await login(page);
    const app = page.locator('[data-part="app"]');
    await page.locator('[data-part="menu-toggle"]').click();
    await expect(app).toHaveAttribute('data-drawer', 'open');
    await expect(page.locator('[data-part="sidebar"]')).toBeInViewport();
    await page.locator('button[data-part="new-session"]').click();
    await expect(app).not.toHaveAttribute('data-drawer', 'open');
    await startSession(page, 'mobile hi');
    await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: mobile hi');
    const input = page.locator('[data-part="composer-input"]');
    await input.fill('second message');
    await input.press('Enter');
    await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: second message');
    const hasHScroll = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(hasHScroll).toBe(false);
  });
});

test.describe('markdown', () => {
  test('single tildes are approximations, not strikethrough; ~~double~~ still strikes', async ({ page }) => {
    await login(page);
    await startSession(page, 'claude (~1,1 GB), Zen (~1 GB) and ~~gone~~');
    const msg = page.locator('[data-part="message-assistant"]').last();
    await expect(msg).toContainText('(~1,1 GB), Zen (~1 GB)');
    await expect(msg.locator('del')).toHaveCount(1);
    await expect(msg.locator('del')).toHaveText('gone');
  });
});
