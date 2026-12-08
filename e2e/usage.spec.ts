import { expect, test } from '@playwright/test';
import { login, startSession } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('usage: shows a row after a fake session', async ({ page }) => {
  await startSession(page, 'usage please');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: usage please');
  await page.goto('/#/usage');
  await expect(page.locator('[data-part="usage-row"]').first()).toBeVisible();
});

test('usage: this computer shows processor and memory above the tokens', async ({ page }) => {
  await page.goto('/#/usage');
  const system = page.locator('[data-part="page-section"][data-section="system"]');
  await expect(system.locator('[data-part="sys-tile"][data-tile="cpu"] [data-part="sys-value"]')).toHaveText(/^\d+%$/);
  await expect(system.locator('[data-part="sys-tile"][data-tile="mem"] [data-part="sys-value"]')).toHaveText(/^\d+%$/);
  await expect(page.locator('[data-part="usage-view"]')).toBeVisible();
});

test('accounts: limit windows show a bar after a turn; usage page has no duplicate limits block', async ({ page }) => {
  await startSession(page, 'limit please');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: limit please');
  await page.goto('/#/accounts');
  const card = page.locator('[data-part="settings-profile"][data-profile="personal"]');
  await expect(card).toBeVisible();
  await expect(card.locator('[data-part="window"]', { hasText: '10%' })).toBeVisible();
  await page.goto('/#/usage');
  await expect(page.locator('[data-part="usage-view"]')).toBeVisible();
  await expect(page.locator('[data-part="limits-section"], [data-part="limit-card"]')).toHaveCount(0);
});

test('menu: usage sits under models', async ({ page }) => {
  await page.goto('/#/');
  const hrefs = await page.locator('[data-part="nav-link"]').evaluateAll((els) => els.map((e) => e.getAttribute('href')));
  expect(hrefs.indexOf('#/usage')).toBe(hrefs.indexOf('#/models') + 1);
});

test.describe('usage per day', () => {
  test.use({ timezoneId: 'Asia/Kolkata' });

  test('usage per day is cut at the midnight of this browser', async ({ page }) => {
    const sent: { groupBy?: string; tzOffset?: number }[] = [];
    page.on('websocket', (ws) =>
      ws.on('framesent', (f) => {
        const frame = JSON.parse(String(f.payload));
        if (frame.op === 'usage.summary') sent.push(frame.params);
      }),
    );
    await page.reload(); // a new socket, so the listener sees its frames
    await page.goto('/#/usage');
    await page.locator('[data-part="usage-controls"] [data-value="day"]').click();
    await expect.poll(() => sent.find((p) => p.groupBy === 'day')?.tzOffset).toBe(330);
    expect(sent.filter((p) => p.groupBy !== 'day').every((p) => p.tzOffset === undefined)).toBe(true);
  });
});
