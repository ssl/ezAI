import { expect, type Page, test } from '@playwright/test';
import { login } from './helpers.ts';

test.describe.configure({ mode: 'serial' });
test.beforeEach(async ({ page }) => {
  await login(page);
});

const tiles = (page: Page) => page.locator('[data-part="tile"][data-kind="picture"]');
async function make(page: Page, prompt: string) {
  const before = await tiles(page).count();
  await page.locator('[data-part="composer-input"]').fill(prompt);
  await page.locator('[data-part="composer-send"]').click();
  await expect(tiles(page)).toHaveCount(before + 1);
}

test('images: the first model is offered on the page itself; then a picture is made step by step', async ({ page }) => {
  await page.goto('/#/images');
  const offer = page.locator('[data-part="images-setup"] [data-part="image-model"]');
  await expect(offer).toHaveCount(1);
  await expect(offer).toContainText('Paint');
  await expect(page.locator('[data-part="composer-input"]')).toBeHidden();
  await offer.locator('[data-part="image-model-get"]').click();
  await expect(offer.locator('[data-part="image-model-progress"]')).toHaveText(/%$/);
  const input = page.locator('[data-part="composer-input"]');
  await expect(input).toBeVisible();
  await expect(page.locator('[data-empty="images"]')).toBeVisible();
  await expect(page.locator('[data-part="composer-send"]')).toBeDisabled();
  await input.fill('a red boat');
  await input.press('Enter');
  await expect(page.locator('[data-part="tile"][data-kind="job"] [data-part="tile-state"]')).toHaveText(/Step \d of 4/);
  await expect(tiles(page)).toHaveCount(1);
  await expect(input).toHaveValue('');
  await expect(tiles(page).locator('img')).toHaveJSProperty('naturalWidth', 1024);
});

test('images: a picture opens large, can be changed, saved as PNG and deleted', async ({ page }) => {
  await page.goto('/#/images');
  await tiles(page).first().locator('button').click();
  const box = page.locator('[data-part="lightbox"]');
  await expect(box.locator('[data-part="picture-prompt"]')).toHaveText('a red boat');
  const [file] = await Promise.all([page.waitForEvent('download'), box.locator('[data-part="picture-save"]').click()]);
  expect(file.suggestedFilename()).toBe('a-red-boat.png');
  await box.locator('[data-part="picture-edit"]').click();
  await expect(box).toHaveCount(0);
  await expect(page.locator('[data-part="composer-image"] img')).toBeVisible();
  await expect(page.locator('[data-part="images-shape"]')).toBeHidden();
  await make(page, 'make it blue');
  await expect(page.locator('[data-part="composer-image"]')).toHaveCount(0);
  await tiles(page).first().locator('button').click();
  await expect(box.locator('[data-part="picture-prompt"]')).toHaveText('make it blue');
  await box.locator('[data-part="picture-delete"]').click();
  await page.locator('[data-part="dialog-confirm"]').click();
  await expect(tiles(page)).toHaveCount(1);
  await page.reload();
  await expect(tiles(page)).toHaveCount(1);
});

test('images: a running picture can be cancelled, a failed one says why, and a picture of your own can be given', async ({ page }) => {
  await page.goto('/#/images');
  const input = page.locator('[data-part="composer-input"]');
  await input.fill('slow [slow]');
  await input.press('Enter');
  const job = page.locator('[data-part="tile"][data-kind="job"]');
  await expect(job.locator('img')).toBeVisible();
  await job.locator('[data-part="tile-stop"]').click();
  await expect(job).toHaveCount(0);
  await input.fill('bad [fail]');
  await input.press('Enter');
  const failed = page.locator('[data-part="tile"][data-kind="failed"]');
  await expect(failed).toContainText('empty results');
  await failed.locator('[data-part="tile-stop"]').click();
  await expect(failed).toHaveCount(0);
  await page.locator('[data-part="images-shape"]').click();
  await page.locator('[data-part="choice-menu"]').getByText('Landscape').click();
  await make(page, 'a wide lake');
  await expect(tiles(page).first()).toHaveAttribute('style', /1\.46/);
  const png = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 300;
      c.height = 600;
      c.getContext('2d')?.fillRect(0, 0, 300, 600);
      return c.toDataURL('image/png').split(',')[1] ?? '';
    }),
    'base64',
  );
  await page.locator('[data-part="images-file"]').setInputFiles({ name: 'own.png', mimeType: 'image/png', buffer: png });
  await expect(page.locator('[data-part="composer-image"]')).toBeVisible();
  await make(page, 'add a moon');
  await expect(tiles(page).first()).toHaveAttribute('style', /0\.49/);
});

test('models: image models and their variants on Hugging Face install, switch and go', async ({ page }) => {
  await page.goto('/#/models');
  await page.locator('[data-part="models-kind"] [data-value="images"]').click();
  await expect(page).toHaveURL(/kind=images/);
  const model = (id: string) => page.locator(`[data-part="image-model"][data-model="${id}"]`);
  await expect(model('paint').locator('[data-part="image-model-current"]')).toBeVisible();
  await model('draw').locator('[data-part="image-model-get"]').click();
  await model('draw').locator('[data-part="image-model-use"]').click();
  await expect(model('draw').locator('[data-part="image-model-current"]')).toBeVisible();
  await page.goto('/#/images');
  await expect(page.locator('[data-part="images-model"]')).toContainText('Draw');
  await expect(page.locator('[data-part="composer-attach"]')).toBeHidden();

  await page.goto('/#/models?kind=images');
  const variant = page.locator('[data-part="hf-item"][data-repo="acme/paint-GGUF"]');
  await variant.locator('[data-part="hf-open"]').click();
  await variant.locator('[data-part="hf-build"]').click();
  await page.locator('[data-part="choice-menu"]').getByText('Q8_0').click();
  await variant.locator('[data-part="hf-get"]').click();
  await expect(variant.locator('[data-part="hf-get"]')).toHaveText('Installed');
  const own = page.locator('[data-part="image-model"]', { hasText: 'paint-Q8_0' });
  await own.locator('[data-part="image-model-remove"]').click();
  await page.locator('[data-part="dialog-confirm"]').click();
  await expect(own).toHaveCount(0);
  await model('paint').locator('[data-part="image-model-use"]').click();
  await expect(model('paint').locator('[data-part="image-model-current"]')).toBeVisible();
});
