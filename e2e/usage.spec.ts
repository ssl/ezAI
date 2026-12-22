import { expect, test } from '@playwright/test';
import { choose, e2eInfo, login, setFolder, startSession } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('usage: shows a row after a fake session', async ({ page }) => {
  await startSession(page, 'usage please');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: usage please');
  await page.goto('/#/usage');
  await expect(page.locator('[data-part="usage-row"]').first()).toBeVisible();
});

test('usage: the tokens of an API account are counted under it', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'router');
  await page.locator('[data-part="ns-kind-option"][data-kind="chat"]').click();
  await page.locator('[data-part="ns-prompt"]').fill('count my tokens');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: count my tokens');
  await page.goto('/#/usage');
  const row = page.locator('[data-part="usage-row"][data-key="router"]');
  await expect(row).toContainText('Router');
  await expect(row.locator('td[data-num]').nth(1)).toHaveText(/^[1-9]\d*$/); // output tokens as the provider reported them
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

test('Fable has a weekly window of its own: the banner of a Fable session names it, the account shows it apart', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'work');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-model"]').click();
  await page.locator('[data-part="model-picker"] [data-model="claude-fable-5-2"]').click();
  await page.locator('[data-part="ns-prompt"]').fill('fable [fablelimit]');
  await page.locator('[data-part="ns-submit"]').click();
  const banner = page.locator('[data-part="limit-banner"]');
  await expect(banner).toHaveAttribute('data-limit', 'fable');
  await expect(banner.locator('strong')).toHaveText('Fable limit reached');
  // the room of a Fable session counts Fable's window; another model on the same account has the room of the others
  await expect(page.locator('[data-part="session-profile"] ~ [data-part="profile-free"]')).toHaveText('0% free');
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'work');
  await page.locator('[data-part="ns-model"]').click();
  await page.locator('[data-part="model-picker"] [data-model="claude-opus-5-6"]').click();
  await expect(page.locator('[data-part="ns-profile"] [data-part="profile-free"]')).toHaveText('90% free');
  await page.goto('/#/accounts');
  const card = page.locator('[data-part="settings-profile"][data-profile="work"]');
  await expect(card.locator('[data-part="window"] [data-part="window-head"]')).toHaveText(['7 days10%', '7 days Fable100%']);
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
