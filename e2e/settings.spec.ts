import { expect, test } from '@playwright/test';
import { daemonRequest, login } from './helpers.ts';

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

test('settings: start at login, and the desktop app with it only while that is on', async ({ page }) => {
  await page.goto('/#/settings');
  const section = page.locator('[data-part="page-section"][data-section="startup"]');
  const login = section.locator('[data-part="startup-login"]');
  const desktop = section.locator('[data-part="startup-desktop"]');
  await expect(section.locator('[data-part="startup-state"]')).toHaveText('Not installed');
  await expect(login).not.toBeChecked();
  await expect(desktop).toBeDisabled();

  await login.click();
  await expect(section.locator('[data-part="startup-state"]')).toHaveText('Starts at login');
  await expect(desktop).toBeEnabled();
  await desktop.click();
  await expect(desktop).toBeChecked();

  await page.reload();
  await expect(login).toBeChecked();
  await expect(desktop).toBeChecked();
  await login.click();
  await expect(section.locator('[data-part="startup-state"]')).toHaveText('Not installed');
  await expect(desktop).toBeDisabled();
  await daemonRequest('startup.set', { openDesktop: false });
});
