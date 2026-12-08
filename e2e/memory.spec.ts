import { expect, type Page, test } from '@playwright/test';
import { daemonRequest, login, startSession } from './helpers.ts';

/** The e2e daemon is shared: no block may outlive this file's tests. */
async function clearMemory() {
  const blocks = (await daemonRequest('memory.list')) as { id: string }[];
  for (const b of blocks) await daemonRequest('memory.delete', { id: b.id });
}

test.beforeEach(async ({ page }) => {
  await clearMemory();
  await login(page);
});
test.afterEach(clearMemory);

async function send(page: Page, prompt: string) {
  const before = await page.locator('[data-part="message-assistant"]').count();
  await page.locator('[data-part="composer-input"]').fill(prompt);
  await page.locator('[data-part="composer-input"]').press('Enter');
  await expect(page.locator('[data-part="message-assistant"]')).toHaveCount(before + 1);
}

test('memory: create a block from the example, a session gets it; off and scoped to another account it does not', async ({ page }) => {
  await page.goto('/#/memory');
  await expect(page.locator('[data-part="page-empty"][data-empty="memory"]')).toBeVisible();
  await page.locator('[data-part="memory-example"]').click();
  await expect(page.locator('[data-part="memory-title-input"]')).toHaveValue('Commits');
  await page.locator('[data-part="memory-text-input"]').fill('Short messages.\nNever push yourself.');
  await expect(page.locator('[data-part="memory-scope-all"]')).toBeChecked();
  await page.locator('[data-part="memory-save"]').click();
  const item = page.locator('[data-part="memory-item"]', { hasText: 'Commits' });
  await expect(item).toBeVisible();
  await expect(item.locator('[data-part="memory-scope"]')).toHaveAttribute('data-scope', 'all');

  await startSession(page, 'what do you know [memory]');
  const reply = page.locator('[data-part="message-assistant"]').last();
  await expect(reply).toContainText('Memory from ezAI (set by the user):');
  await expect(reply).toContainText('Never push yourself.');
  const indicator = page.locator('[data-part="session-memory"]');
  await expect(indicator.locator('[data-part="session-memory-count"]')).toHaveText('1');
  const session = page.url();

  // switched off: the next turn has no memory and the header no longer counts it
  await indicator.click();
  await expect(page).toHaveURL(/#\/memory$/);
  await item.locator('[data-part="memory-toggle"]').click();
  await expect(item).toHaveAttribute('data-enabled', 'false');
  await page.goto(session);
  await expect(page.locator('[data-part="session-memory"]')).toHaveCount(0);
  await send(page, 'and now [memory]');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Memory: none');

  // on again, but only for the Work account: this Personal session still has none
  await page.goto('/#/memory');
  await item.locator('[data-part="memory-toggle"]').click();
  await item.locator('[data-part="memory-edit"]').click();
  await page.locator('[data-part="memory-scope-some"]').check();
  await page.locator('[data-part="memory-account"][data-profile="work"]').check();
  await page.locator('[data-part="memory-save"]').click();
  await expect(item.locator('[data-part="memory-scope"]')).toHaveAttribute('data-scope', 'some');
  await expect(item.locator('[data-part="memory-scope"]')).toContainText('Work');
  await page.goto(session);
  await send(page, 'still [memory]');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Memory: none');

  await startSession(page, 'on work [memory]', 'work');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Never push yourself.');
  await expect(page.locator('[data-part="session-memory-count"]')).toHaveText('1');
});

test('memory: blocks can be reordered and deleted', async ({ page }) => {
  await daemonRequest('memory.create', { title: 'First', text: 'one' });
  await daemonRequest('memory.create', { title: 'Second', text: 'two' });
  await page.goto('/#/memory');
  const titles = page.locator('[data-part="memory-title"]');
  await expect(titles).toHaveText(['First', 'Second']);
  await expect(page.locator('[data-part="memory-item"]').first().locator('[data-part="memory-up"]')).toBeDisabled();
  await page.locator('[data-part="memory-item"]', { hasText: 'Second' }).locator('[data-part="memory-up"]').click();
  await expect(titles).toHaveText(['Second', 'First']);
  await page.locator('[data-part="memory-item"]', { hasText: 'First' }).locator('[data-part="memory-edit"]').click();
  await page.locator('[data-part="memory-delete"]').click();
  await page.locator('[data-part="dialog-confirm"]').click();
  await expect(titles).toHaveText(['Second']);
});
