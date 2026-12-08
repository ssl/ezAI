import { expect, type Page, test } from '@playwright/test';
import { e2eInfo, login, setFolder } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
  await page.goto('/#/accounts');
});

const row = (page: import('@playwright/test').Page, id: string) => page.locator(`[data-part="settings-profile"][data-profile="${id}"]`);

test('accounts: add through the login link, re-link by pasting, remove', async ({ page }) => {
  await page.locator('[data-part="account-add"]').click();
  await page.locator('[data-part="account-name"]').fill('Side');
  await page.locator('[data-part="account-start"]').click();
  await expect(page.locator('[data-part="account-link"]')).toHaveAttribute('href', /^https:\/\/claude\.com\/cai\/oauth\/authorize\?/);
  await page.screenshot({ path: test.info().outputPath('add-account.png'), fullPage: true });
  await page.locator('[data-part="account-code"]').fill('good-code#state');
  await page.locator('[data-part="account-finish"]').click();
  await expect(row(page, 'side')).toContainText('Side');
  await expect(page.locator('[data-part="account-panel"]')).toBeHidden();

  await row(page, 'side').locator('[data-part="profile-edit"]').click();
  await page.locator('[data-part="account-relink"]').click();
  await page.locator('[data-part="account-paste"] summary').click();
  await page.locator('[data-part="account-token"]').fill('not-a-token');
  await page.locator('[data-part="account-token-save"]').click();
  await expect(page.locator('[data-part="account-status"]')).toContainText('sk-ant-oat');
  await page.locator('[data-part="account-token"]').fill(`sk-ant-oat01-${'E2E'.repeat(20)}`);
  await page.locator('[data-part="account-token-save"]').click();
  await expect(page.locator('[data-part="account-panel"]')).toBeHidden();

  await row(page, 'side').locator('[data-part="profile-edit"]').click();
  await page.locator('[data-part="account-remove"]').click();
  await page.locator('[data-part="dialog-confirm"]').click();
  await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);
  await expect(row(page, 'side')).toHaveCount(0);
});

test('accounts: a wrong code returns to the first step; the local profile is not listed here', async ({ page }) => {
  await expect(row(page, 'local')).toHaveCount(0);
  await page.locator('[data-part="account-add"]').click();
  await page.locator('[data-part="account-name"]').fill('Wrong');
  await page.locator('[data-part="account-start"]').click();
  await page.locator('[data-part="account-code"]').fill('wrong-code#state');
  await page.locator('[data-part="account-finish"]').click();
  await expect(page.locator('[data-part="account-status"]')).toContainText('not accepted');
  await expect(page.locator('[data-part="account-start"]')).toBeEnabled();
  await page.locator('[data-part="account-cancel"]').click();
  await expect(row(page, 'wrong')).toHaveCount(0);
});

async function addAccount(page: Page, type: 'chatgpt' | 'google', name: string) {
  await page.goto('/#/accounts');
  await page.locator('[data-part="account-add"]').click();
  await page.locator(`[data-part="provider-option"][data-type="${type}"]`).click();
  await page.locator('[data-part="account-name"]').fill(name);
  await page.locator('[data-part="account-start"]').click();
}

async function removeAccount(page: Page, id: string) {
  await page.goto('/#/accounts');
  await row(page, id).locator('[data-part="profile-edit"]').click();
  await page.locator('[data-part="account-remove"]').click();
  await page.locator('[data-part="dialog-confirm"]').click();
  await expect(row(page, id)).toHaveCount(0);
}

test('ChatGPT and Google: add, sign in through the client, start a session on each', async ({ page }) => {
  await addAccount(page, 'chatgpt', 'E2E Chat');
  await expect(page.locator('[data-part="account-link"]')).toHaveAttribute('href', /^https:\/\/auth\.openai\.com\//);
  await expect(page.locator('[data-part="account-panel"]')).toBeHidden();
  await expect(row(page, 'e2e-chat')).toContainText('ChatGPT');
  await addAccount(page, 'google', 'E2E Google');
  await expect(page.locator('[data-part="account-panel"]')).toBeHidden();
  await expect(row(page, 'e2e-google')).toContainText('Google');

  for (const [id, reply] of [
    ['e2e-chat', 'Codex: same question'],
    ['e2e-google', 'Google: same question'],
  ] as const) {
    await page.goto('/#/new');
    await page.locator('[data-part="ns-profile"]').click();
    await page.locator(`[data-part="choice-row"][data-value="${id}"]`).click();
    await setFolder(page, e2eInfo().work);
    await page.locator('[data-part="ns-prompt"]').fill('same question');
    await page.locator('[data-part="ns-submit"]').click();
    await expect(page).toHaveURL(/#\/s\//);
    await expect(page.locator('[data-part="session-root"], body')).toContainText(reply);
  }

  await removeAccount(page, 'e2e-chat');
  await removeAccount(page, 'e2e-google');
});
