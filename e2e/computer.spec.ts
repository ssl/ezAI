// Computer use on the e2e daemon's fake screen, mouse and keyboard: the Settings switch, the session toggle, an approved click, a screenshot.
import { expect, type Page, test } from '@playwright/test';
import { daemonRequest, login, startSession } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await daemonRequest('computer.set', { enabled: false });
  await login(page);
});
test.afterEach(async () => {
  await daemonRequest('computer.set', { enabled: false });
});

async function send(page: Page, prompt: string) {
  const input = page.locator('[data-part="composer-input"]');
  await input.fill(prompt);
  await input.press('Enter');
}
const menuItem = (page: Page, text: RegExp) => page.locator('[data-part="session-menu"] button', { hasText: text });

test('the Settings switch turns computer use on and shows both permissions', async ({ page }) => {
  await page.goto('/#/settings');
  const section = page.locator('[data-part="page-section"][data-section="computer"]');
  await expect(section).toBeVisible();
  await expect(section.locator('[data-part="computer-state"]')).toHaveText('Off');
  await expect(section.locator('[data-part="settings-row"][data-permission]')).toHaveCount(0);
  await section.locator('[data-part="computer-switch"]').check();
  await expect(section.locator('[data-part="computer-state"]')).toHaveText('On');
  for (const pane of ['screen', 'accessibility']) {
    const row = section.locator(`[data-permission="${pane}"]`);
    await expect(row).toHaveAttribute('data-granted', 'true');
    await expect(row.locator('[data-part="computer-permission-state"]')).toHaveText('Allowed');
    await expect(row.locator('[data-part="computer-open-settings"]')).toHaveCount(0);
  }
  expect(await daemonRequest('computer.status')).toMatchObject({ enabled: true });
  await section.locator('[data-part="computer-switch"]').uncheck();
  await expect(section.locator('[data-part="computer-state"]')).toHaveText('Off');
});

test('a session offers computer use only while Settings has it on', async ({ page }) => {
  await startSession(page, 'hello');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hello');
  await page.locator('[data-part="session-actions"]').click();
  await expect(menuItem(page, /computer use/i)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await daemonRequest('computer.set', { enabled: true });
  await page.locator('[data-part="session-actions"]').click();
  await menuItem(page, /Turn on computer use/).click();
  const toggle = page.locator('[data-part="computer-toggle"]');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(toggle).toHaveCount(0);
  await page.locator('[data-part="session-actions"]').click();
  await expect(menuItem(page, /Turn on computer use/)).toBeVisible();
});

test('a screenshot shows in its tool row unasked; a click waits for approval and then runs', async ({ page }) => {
  await daemonRequest('computer.set', { enabled: true });
  await startSession(page, 'hello');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hello');
  await page.locator('[data-part="session-actions"]').click();
  await menuItem(page, /Turn on computer use/).click();
  await expect(page.locator('[data-part="computer-toggle"]')).toBeVisible();

  await send(page, '[computer screenshot {}]');
  const shot = page.locator('[data-part="tool-call"][data-tool="mcp__computer__screenshot"]');
  await expect(shot).toHaveAttribute('data-state', 'done');
  await expect(shot.locator('[data-part="tool-name"]')).toHaveText('Screenshot');
  await expect(shot.locator('[data-part="message-images"] img')).toHaveCount(1);
  await expect(page.locator('[data-part="approval"]')).toHaveCount(0);

  await send(page, '[computer click {"x":100,"y":200}]');
  const card = page.locator('[data-part="approval"][data-tool="mcp__computer__click"]');
  await expect(card.locator('[data-part="approval-head"]')).toContainText('Click');
  await expect(card.locator('[data-part="approval-input"]')).toHaveText('100, 200');
  await card.locator('[data-action="allow"]').click();
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Computer: clicked at 100,200');
  const row = page.locator('[data-part="tool-call"][data-tool="mcp__computer__click"]');
  await expect(row.locator('[data-part="tool-preview"]')).toHaveText('100, 200');
});
