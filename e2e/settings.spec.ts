import { expect, test } from '@playwright/test';
import { login } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('settings: profile editor saves env and rejects forbidden keys', async ({ page }) => {
  await page.goto('/#/accounts');
  const row = page.locator('[data-part="settings-profile"][data-profile="work"]');
  await row.locator('[data-part="profile-edit"]').click();
  const sheet = page.locator('[data-part="sheet"]');
  await sheet.locator('[data-part="profile-env"]').fill('HOME=/x');
  await sheet.locator('[data-part="profile-save"]').click();
  await expect(sheet.locator('[data-part="profile-editor-msg"]')).toContainText(/not allowed/);
  await sheet.locator('[data-part="profile-env"]').fill('MY_VAR=1');
  await sheet.locator('[data-part="profile-save"]').click();
  await expect(sheet.locator('[data-part="profile-editor-msg"]')).toHaveText(/Saved/);
  await expect(sheet.locator('[data-part="mcp-none"]')).toBeVisible();
});

test('settings: no default account anywhere, logging out asks first', async ({ page }) => {
  await page.goto('/#/settings');
  await expect(page.locator('[data-part="page"] [data-part="settings-default-profile"]')).toHaveCount(0);
  await page.locator('[data-part="logout"]').click();
  await expect(page.locator('[data-part="session-dialog"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-part="settings-theme"]')).toBeVisible();

  await page.goto('/#/accounts');
  await page.locator('[data-part="settings-profile"][data-profile="work"] [data-part="profile-edit"]').click();
  await expect(page.locator('[data-part="sheet"] [data-part="profile-label"]')).toBeVisible();
  await expect(page.locator('[data-part="sheet"] [data-part="settings-default-profile"]')).toHaveCount(0);
  await expect(page.locator('[data-part="sheet"] [data-part="profile-default-model"]')).toHaveCount(0);
});
