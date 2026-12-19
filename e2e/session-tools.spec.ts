import { expect, test } from '@playwright/test';
import { daemonRequest, e2eInfo, login, startSession } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('a message from another session: the approval names the target and shows the message, the transcript says whose it is', async ({
  page,
}) => {
  const target = (await daemonRequest('sessions.create', {
    kind: 'code',
    profileId: 'personal',
    cwd: e2eInfo().work,
    prompt: 'cross target',
  })) as { id: string };
  await startSession(page, `[sessions send_to_session ${JSON.stringify({ id: target.id, message: 'hello from the other one' })}]`);
  const sender = decodeURIComponent(page.url().split('#/s/')[1] ?? '');
  const card = page.locator('[data-part="approval"][data-tool="mcp__ezai__send_to_session"]');
  await expect(card.locator('[data-part="approval-head"] strong')).toHaveText('Send to cross target');
  await expect(card.locator('[data-part="approval-input"]')).toHaveText('hello from the other one');
  await card.locator('[data-action="allow"]').click();
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Tool: Sent.');

  const { session } = (await daemonRequest('sessions.get', { id: sender })) as { session: { title: string } };
  await page.goto(`/#/s/${encodeURIComponent(target.id)}`);
  const from = page.locator('[data-part="message"][data-role="user"] [data-part="message-from"]');
  await expect(from).toHaveText(`From ${session.title}`);
  await expect(
    page.locator('[data-part="message"]', { has: page.locator('[data-part="message-from"]') }).locator('[data-part="message-user"]'),
  ).toHaveText('hello from the other one');
  await expect(page.locator('[data-part="message-from"]')).toHaveCount(1);
  await from.click();
  await expect(page).toHaveURL(new RegExp(`#/s/${sender}$`));
});
