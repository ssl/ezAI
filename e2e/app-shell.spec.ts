import { expect, test } from '@playwright/test';
import { e2eInfo, login } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('command palette: opens with the shortcut and jumps to a screen', async ({ page }) => {
  await page.goto('/#/new');
  await expect(page.locator('div[data-part="new-session"]')).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = page.locator('[data-part="palette"]');
  await expect(palette).toBeVisible();
  await page.locator('[data-part="palette-input"]').fill('subscr');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/accounts$/);
  await expect(palette).toHaveCount(0);
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);
});

test('command palette: a language change from another client while it is open leaves the shortcut working', async ({ page }) => {
  await page.goto('/#/new');
  await page.keyboard.press('Control+k');
  const palette = page.locator('[data-part="palette"]');
  await expect(palette).toBeVisible();
  // another client of the same daemon switches the language, which redraws the shell
  await page.evaluate(
    (token) =>
      new Promise<void>((resolve) => {
        const ws = new WebSocket(`ws://${location.host}/ws`);
        ws.onopen = () => ws.send(JSON.stringify({ op: 'auth', token }));
        ws.onmessage = (m) => {
          const f = JSON.parse(String(m.data));
          if (f.ev === 'auth.ok') ws.send(JSON.stringify({ id: 1, op: 'settings.update', params: { language: 'nl' } }));
          else if (f.id === 1) {
            ws.close();
            resolve();
          }
        };
      }),
    e2eInfo().token,
  );
  await expect(page.locator('html')).toHaveAttribute('lang', 'nl');
  await expect(palette).toHaveCount(0);
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
});

test('sheet: Escape closes an untouched form at once and asks before throwing typed text away', async ({ page }) => {
  await page.goto('/#/routines');
  const sheet = page.locator('[data-part="sheet"]');
  await page.locator('[data-part="routine-new"]').click();
  await expect(sheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  await page.locator('[data-part="routine-new"]').click();
  await page.locator('[data-part="routine-name-input"]').fill('Draft');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-part="session-dialog"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeVisible();
  await expect(page.locator('[data-part="routine-name-input"]')).toHaveValue('Draft');
  await page.locator('[data-part="sheet-scrim"]').click({ position: { x: 5, y: 5 } });
  await page.locator('[data-part="dialog-confirm"]').click();
  await expect(sheet).toHaveCount(0);
});
