import { expect, type Page, test } from '@playwright/test';
import { daemonRequest, holdRequests, hookSockets, login, releaseRequests, startSession } from './helpers.ts';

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

/** Every session here has a reply already: counted before the history is on screen, the old reply would pass for the new one. */
async function send(page: Page, prompt: string) {
  await expect(page.locator('[data-part="message-assistant"]').first()).toBeVisible();
  await expect(page.locator('[data-part="messages"][aria-busy]')).toHaveCount(0);
  const before = await page.locator('[data-part="message-assistant"]').count();
  await page.locator('[data-part="composer-input"]').fill(prompt);
  await page.locator('[data-part="composer-input"]').press('Enter');
  await expect(page.locator('[data-part="message-assistant"]')).toHaveCount(before + 1);
}

test('memory: create a block from the empty page, a session gets it; off and scoped to another account it does not', async ({ page }) => {
  await page.goto('/#/memory');
  await expect(page.locator('[data-part="page-empty"][data-empty="memory"]')).toBeVisible();
  // the head holds the page's action; the empty state does not repeat it
  await expect(page.locator('[data-part="page-empty"][data-empty="memory"] button')).toHaveCount(0);
  await page.locator('[data-part="memory-new"]').click();
  await expect(page.locator('[data-part="memory-title-input"]')).toHaveValue('');
  await expect(page.locator('[data-part="memory-enabled-input"]')).toBeChecked();
  await page.locator('[data-part="memory-title-input"]').fill('Commits');
  await page.locator('[data-part="memory-text-input"]').fill('Short messages.\nNever push yourself.');
  await expect(page.locator('[data-part="memory-scope-all"]')).toBeChecked();
  await page.locator('[data-part="memory-save"]').click();
  const item = page.locator('[data-part="memory-item"]', { hasText: 'Commits' });
  await expect(item).toBeVisible();
  await expect(item.locator('[data-part="memory-scope"]')).toHaveAttribute('data-scope', 'all');
  await expect(item.locator('[data-part="memory-scope"]')).toHaveText('All accounts');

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

test('memory: blocks are reordered and deleted from the row menu', async ({ page }) => {
  await daemonRequest('memory.create', { title: 'First', text: 'one' });
  await daemonRequest('memory.create', { title: 'Second', text: 'two' });
  await page.goto('/#/memory');
  const titles = page.locator('[data-part="memory-title"]');
  await expect(titles).toHaveText(['First', 'Second']);
  const row = (title: string) => page.locator('[data-part="memory-item"]', { hasText: title });
  const menuItem = (name: string) => page.getByRole('menuitem', { name });

  await row('First').locator('[data-part="memory-menu"]').click();
  await expect(menuItem('Move up')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);

  await row('Second').locator('[data-part="memory-menu"]').click();
  await menuItem('Move up').click();
  await expect(titles).toHaveText(['Second', 'First']);
  // the focus stays on the moved row, so it can be moved again from the keyboard
  await expect(row('Second').locator('[data-part="memory-menu"]')).toBeFocused();

  // from the row menu, after a confirm
  await row('First').locator('[data-part="memory-menu"]').click();
  await menuItem('Delete').click();
  await page.locator('[data-part="dialog-confirm"]').click();
  await expect(titles).toHaveText(['Second']);

  // and from the sheet
  await row('Second').locator('[data-part="memory-edit"]').click();
  await page.locator('[data-part="memory-delete"]').click();
  await page.locator('[data-part="dialog-confirm"]').click();
  await expect(page.locator('[data-part="page-empty"][data-empty="memory"]')).toBeVisible();
});

test('an editor opened while a flip of the switch is on its way starts from the flip, and saving keeps it', async ({ page }) => {
  await daemonRequest('memory.create', { title: 'Flip', text: 'Short messages.', enabled: false, scope: 'all' });
  await hookSockets(page);
  await page.goto('/#/memory');
  const item = page.locator('[data-part="memory-item"]', { hasText: 'Flip' });
  await expect(item).toHaveAttribute('data-enabled', 'false');
  await holdRequests(page, '"memory.update"');
  await item.locator('[data-part="memory-toggle"]').click();
  await item.locator('[data-part="memory-edit"]').click();
  await expect(page.locator('[data-part="memory-enabled-input"]')).toBeChecked();
  await holdRequests(page, '');
  await releaseRequests(page);
  await page.locator('[data-part="memory-save"]').click();
  await expect(item).toHaveAttribute('data-enabled', 'true');
  expect(((await daemonRequest('memory.list')) as { title: string; enabled: boolean }[]).find((b) => b.title === 'Flip')?.enabled).toBe(
    true,
  );
});
