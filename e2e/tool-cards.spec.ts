import { expect, test } from '@playwright/test';
import { login, startSession as start, startSession } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('subagent steps are nested in the Task card, also after reload', async ({ page }) => {
  await startSession(page, 'look [subagent]');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Found it.');
  const check = async () => {
    const task = page.locator('[data-part="tool-call"][data-tool="Task"]');
    await expect(task).toHaveCount(1);
    await expect(task.locator('[data-part="subagent-count"]')).toHaveText('(2)');
    await task.locator('[data-part="subagent-steps"] > summary').click();
    await expect(task.locator('[data-part="subagent-text"]')).toHaveText('Looking for the config.');
    await expect(task.locator('[data-part="tool-call"][data-tool="Read"][data-state="done"]')).toBeVisible();
    await expect(page.locator('[data-part="messages"] > [data-part="tool-call"][data-tool="Read"]')).toHaveCount(0);
  };
  await check();
  await page.reload();
  await check();
});

test('tasks bar shows a background task, stop works', async ({ page }) => {
  await startSession(page, 'run [bg]');
  const bar = page.locator('[data-part="tasks-bar"]');
  await expect(bar).toBeVisible();
  await expect(bar).toHaveAttribute('data-active', 'true');
  await bar.locator('[data-part="tasks-toggle"]').click();
  const row = bar.locator('[data-part="task-row"]');
  await expect(row).toHaveAttribute('data-status', 'running');
  await row.locator('[data-part="task-stop"]').click();
  await expect(row).toHaveAttribute('data-status', 'stopped');
  await expect(bar).toHaveAttribute('data-active', 'false');
});

test('todo list renders as a checklist', async ({ page }) => {
  await start(page, 'plan [todo]');
  const list = page.locator('[data-part="todo-list"]');
  await expect(list.locator('li')).toHaveCount(3);
  await expect(list.locator('li[data-status="in_progress"]')).toContainText('Fixing the bug');
});

test('edit approval shows a diff', async ({ page }) => {
  await start(page, 'change [edit]');
  const card = page.locator('[data-part="approval"][data-tool="Edit"]');
  await expect(card.locator('[data-kind="del"]')).toContainText('one');
  await expect(card.locator('[data-kind="add"]')).toContainText('two');
  await card.locator('[data-action="allow"]').click();
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Approved.');
});

test('plan approval: plan text and buttons', async ({ page }) => {
  await start(page, 'go [plan]');
  const card = page.locator('[data-part="approval"][data-tool="ExitPlanMode"]');
  await expect(card.locator('[data-part="plan-body"]')).toContainText('Do the thing');
  await card.locator('[data-action="plan-ask"]').click();
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Approved.');
});

test('AskUserQuestion: pick an option, answer goes back', async ({ page }) => {
  await start(page, 'question [ask]');
  const card = page.locator('[data-part="approval"][data-tool="AskUserQuestion"]');
  await card.locator('[data-action="answers"]').click();
  await expect(card.locator('.ez-error')).toBeVisible();
  await card.locator('[data-part="ask-option"]', { hasText: 'Purple' }).click();
  await card.locator('[data-action="answers"]').click();
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Which colour?');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Purple');
});

test('the lasting allow names what the daemon remembers, before and after the click', async ({ page }) => {
  await start(page, 'run [tool] please');
  const card = page.locator('[data-part="approval"][data-tool="Bash"]');
  const always = card.locator('[data-action="always"]');
  await expect(always).toHaveText('Always allow “echo …” this session');
  await always.click();
  await expect(card).toHaveAttribute('data-state', 'always');
  await expect(card.locator('[data-part="approval-status"]')).toHaveText('Always allow “echo …” this session');
});
