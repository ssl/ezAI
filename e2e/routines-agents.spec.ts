import { expect, test } from '@playwright/test';
import { choose, e2eInfo, login } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('routines: create, run now, task links to session', async ({ page }) => {
  await page.goto('/#/routines');
  await page.locator('[data-part="routine-new"]').click();
  await page.locator('[data-part="routine-name-input"]').fill('e2e routine');
  await page.locator('[data-part="routine-cwd-input"]').fill(e2eInfo().work);
  await page.locator('[data-part="routine-prompt-input"]').fill('routine hello');
  await page.locator('[data-part="routine-form"] button[type="submit"]').click();
  const item = page.locator('[data-part="routine-item"]', { hasText: 'e2e routine' });
  await expect(item).toBeVisible();
  await item.locator('[data-part="routine-run"]').click();
  const link = page.locator('[data-part="task-item"] [data-part="task-link"]').first();
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: routine hello');
});

test('routines: sessions kept with the routine are in no list, open from its runs, and can be put in the list', async ({ page }) => {
  await page.goto('/#/routines');
  await page.locator('[data-part="routine-new"]').click();
  await page.locator('[data-part="routine-name-input"]').fill('quiet routine');
  await page.locator('[data-part="routine-cwd-input"]').fill(e2eInfo().work);
  await page.locator('[data-part="routine-prompt-input"]').fill('quiet hello');
  await choose(page, 'routine-sessions-input', 'hidden');
  await page.locator('[data-part="routine-form"] button[type="submit"]').click();
  const item = page.locator('[data-part="routine-item"]', { hasText: 'quiet routine' });
  await item.locator('[data-part="routine-history"]').click();
  const sheet = page.locator('[data-part="sheet"][data-sheet="routine-runs"]');
  await expect(sheet).toContainText('Not run yet.');
  await sheet.locator('[data-part="sheet-close"]').click();
  await item.locator('[data-part="routine-run"]').click();
  await item.locator('[data-part="routine-history"]').click();
  // the open history follows the run
  await expect(sheet.locator('[data-part="task-item"]')).toHaveAttribute('data-status', 'done');
  const tab = page.locator('[data-part="session-list"] [data-part="session-item"]', { hasText: 'quiet routine' });
  await expect(tab).toHaveCount(0);
  await sheet.locator('[data-part="task-link"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: quiet hello');
  await expect(tab).toHaveCount(0);
  await page.locator('[data-part="session-actions"]').click();
  await page.getByText('Show in the session list').click();
  await expect(tab).toHaveCount(1);
});

test('notifications: task.done shows a toast while on another page, and it opens the session', async ({ page }) => {
  await page.goto('/#/routines');
  await page.locator('[data-part="routine-new"]').click();
  await page.locator('[data-part="routine-name-input"]').fill('toast routine');
  await page.locator('[data-part="routine-cwd-input"]').fill(e2eInfo().work);
  await page.locator('[data-part="routine-prompt-input"]').fill('toast hello');
  await page.locator('[data-part="routine-form"] button[type="submit"]').click();
  const item = page.locator('[data-part="routine-item"]', { hasText: 'toast routine' });
  await expect(item).toBeVisible();
  await item.locator('[data-part="routine-run"]').click();
  await page.goto('/#/settings');
  const toast = page.locator('[data-part="toasts"] [data-part="toast"]').and(page.locator('[data-tone="success"]')).first(); // only task.done raises a success toast
  await expect(toast).toBeVisible();
  await toast.locator('[data-part="toast-open"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: toast hello');
});

test('agents: create an agent, give it a job, approve the result', async ({ page }) => {
  await page.goto('/#/agents');
  await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible();
  await page.locator('[data-part="agent-add"]').click();
  await page.locator('[data-part="agent-name"]').fill('Reviewer');
  await page.locator('[data-part="agent-role"]').fill('Code reviewer');
  await page.locator('[data-part="agent-instructions"]').fill('Be strict.');
  await page.locator('[data-part="agent-model"]').click();
  await expect(page.locator('[data-part="model-picker"] [data-part="model-row"]').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('[data-part="agent-cwd"]').fill(e2eInfo().work);
  await page.locator('[data-part="agent-save"]').click();
  const agent = page.locator('[data-part="agent"]', { hasText: 'Reviewer' });
  await expect(agent).toBeVisible();
  await expect(page.locator('[data-part="agent-form"]')).toBeHidden();
  await agent.locator('[data-part="agent-job-new"]').click();
  await agent.locator('[data-part="job-title"]').fill('Check the login flow');
  await agent.locator('[data-part="job-create"]').click();
  const review = page.locator('[data-part="review-item"]', { hasText: 'Check the login flow' });
  await expect(review).toBeVisible();
  await expect(review.locator('[data-part="job-result"]')).toContainText('Be strict.');
  await review.locator('[data-part="job-approve"]').click();
  await expect(review).toHaveCount(0);
  await expect(page.locator('[data-part="job-item"][data-status="done"]', { hasText: 'Check the login flow' })).toBeVisible();
  await agent.locator('[data-part="agent-pause"]').click();
  await expect(agent.locator('[data-part="agent-status"]')).toHaveText('Paused');
});

test('agents: no costs section', async ({ page }) => {
  await page.goto('/#/agents');
  await expect(page.locator('[data-part="costs-body"]')).toHaveCount(0);
});

test('a filled-in sheet asks before Back throws it away', async ({ page }) => {
  await page.goto('/#/agents');
  await page.goto('/#/routines');
  await page.locator('[data-part="routine-new"]').click();
  await page.locator('[data-part="routine-name-input"]').fill('typed name');
  const dialog = page.locator('[data-part="session-dialog"]');
  await page.goBack();
  await expect(dialog.locator('[data-part="dialog-confirm"]')).toBeVisible();
  await expect(page).toHaveURL(/#\/routines$/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-part="routine-name-input"]')).toHaveValue('typed name');
  await expect(page).toHaveURL(/#\/routines$/);
  await page.goBack();
  await dialog.locator('[data-part="dialog-confirm"]').click();
  await expect(page).toHaveURL(/#\/agents$/);
  await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);

  // an untouched sheet goes without a question
  await page.goto('/#/routines');
  await page.locator('[data-part="routine-new"]').click();
  await expect(page.locator('[data-part="sheet"]')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#\/agents$/);
  await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
});
