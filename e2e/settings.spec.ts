import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { choose, daemonRequest, e2eInfo, login, setFolder } from './helpers.ts';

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

test('settings: folders are added, made the default and removed; a missing default is created from Settings', async ({ page }) => {
  const { work } = e2eInfo();
  const extra = join(work, 'e2e-folders');
  const gone = join(work, 'e2e-gone');
  mkdirSync(extra, { recursive: true });
  mkdirSync(gone, { recursive: true });
  try {
    await page.goto('/#/settings');
    const section = page.locator('[data-part="page-section"][data-section="folders"]');
    const rows = section.locator('[data-part="folder-row"]');
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('[data-part="folder-default"]')).toBeVisible();
    // the only folder cannot go
    await expect(rows.first().locator('[data-part="folder-remove"]')).toBeDisabled();

    await section.locator('[data-part="folder-input"]').fill('not/a/full/path');
    await section.locator('[data-part="folder-add"]').click();
    await expect(section.locator('[data-part="page-error"]')).toContainText('not a full path');
    await section.locator('[data-part="folder-input"]').fill(extra);
    await section.locator('[data-part="folder-input"]').press('Enter');
    await expect(rows).toHaveCount(2);
    await expect(section.locator('[data-part="folder-input"]')).toHaveValue('');
    await section.locator(`[data-part="folder-row"][data-path="${extra}"] [data-part="folder-make-default"]`).click();
    await expect(rows.first()).toHaveAttribute('data-path', extra);
    await section.locator(`[data-part="folder-row"][data-path="${extra}"] [data-part="folder-remove"]`).click();
    await expect(rows).toHaveCount(1);

    // a default folder that is gone: New says so and links here, where it can be made again
    await daemonRequest('folders.set', { roots: [gone, work] });
    rmSync(gone, { recursive: true });
    await page.goto('/#/new');
    await choose(page, 'ns-profile', 'personal');
    await setFolder(page, gone);
    await page.locator('[data-part="ns-prompt"]').fill('hi');
    await page.locator('[data-part="ns-submit"]').click();
    await expect(page.locator('[data-part="ns-error"]')).toContainText('does not exist');
    await page.locator('[data-part="ns-folders-link"]').click();
    const missing = section.locator(`[data-part="folder-row"][data-path="${gone}"]`);
    await expect(missing).toHaveAttribute('data-missing', 'true');
    await missing.locator('[data-part="folder-create"]').click();
    await expect(missing).toHaveAttribute('data-missing', 'false');
    expect(existsSync(gone)).toBe(true);
  } finally {
    await daemonRequest('folders.set', { roots: [work] });
    rmSync(extra, { recursive: true, force: true });
    rmSync(gone, { recursive: true, force: true });
  }
});

test('settings: a folder is chosen by walking to it, also outside the current ones', async ({ page }) => {
  const { work } = e2eInfo();
  const outside = mkdtempSync(join(tmpdir(), 'ezai-e2e-pick-'));
  mkdirSync(join(outside, 'picked'));
  try {
    await page.goto('/#/settings');
    const section = page.locator('[data-part="page-section"][data-section="folders"]');
    await section.locator('[data-part="folder-browse"]').click();
    const picker = page.locator('[data-part="folder-picker"]');
    await expect(picker).toBeVisible();
    await picker.locator('[data-part="cwd-input"]').fill(outside);
    await picker.locator('[data-part="cwd-up"]').click();
    await picker.locator(`[data-part="choice-row"][data-value="${realpathSync(outside)}"]`).click();
    await picker.locator(`[data-part="choice-row"][data-value="${join(realpathSync(outside), 'picked')}"]`).click();
    await picker.locator('[data-part="cwd-use"]').click();
    await expect(section.locator('[data-part="folder-row"]')).toHaveCount(2);
    await expect(section.locator(`[data-part="folder-row"][data-path="${join(realpathSync(outside), 'picked')}"]`)).toBeVisible();
  } finally {
    await daemonRequest('folders.set', { roots: [work] });
    rmSync(outside, { recursive: true, force: true });
  }
});
