import { expect, test } from '@playwright/test';
import { OLLAMA_STUB_URL } from './env.ts';
import { choose, login } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

const ollamaCtl = (o: object) => fetch(`${OLLAMA_STUB_URL}/__ctl`, { method: 'POST', body: JSON.stringify(o) });

test('models: graceful not-running state', async ({ page }) => {
  await ollamaCtl({ up: false });
  await page.goto('/#/models');
  await expect(page.locator('[data-part="models-down"]')).toBeVisible();
  await expect(page.locator('[data-part="ollama-manual"]').getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.locator('[data-part="ollama-manual"] a')).toHaveAttribute('href', 'https://ollama.com/download');
});

test('models: delete asks for confirmation; cancel keeps the model, accept removes it', async ({ page }) => {
  await ollamaCtl({ up: true, models: ['stub-a:1b', 'stub-b:1b'] });
  try {
    await page.goto('/#/models');
    const row = page.locator('tr, [data-part="local-model-row"]', { hasText: 'stub-a:1b' }).first();
    await expect(row).toBeVisible();
    const dialog = page.locator('[data-part="session-dialog"]');
    await row.locator('[data-part="model-delete"]').click();
    await expect(dialog).toContainText('stub-a:1b');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.reload();
    await expect(page.locator('tr, [data-part="local-model-row"]', { hasText: 'stub-a:1b' }).first()).toBeVisible();
    await page.locator('tr, [data-part="local-model-row"]', { hasText: 'stub-a:1b' }).first().locator('[data-part="model-delete"]').click();
    await page.locator('[data-part="dialog-confirm"]').click();
    await expect(page.locator('tr, [data-part="local-model-row"]', { hasText: 'stub-a:1b' })).toHaveCount(0);
    await expect(page.locator('tr, [data-part="local-model-row"]', { hasText: 'stub-b:1b' }).first()).toBeVisible();
  } finally {
    await ollamaCtl({ up: false, models: [] });
  }
});

test('models page: no Claude block, the download sheet opens from the head', async ({ page }) => {
  await fetch(`${OLLAMA_STUB_URL}/__ctl`, { method: 'POST', body: JSON.stringify({ up: true, models: [] }) });
  try {
    await page.goto('/#/models');
    await page.locator('[data-part="models-pull-open"]').click();
    await expect(page.locator('[data-part="pull-name"]')).toBeVisible();
    await expect(page.locator('[data-part="models-claude"]')).toHaveCount(0);
  } finally {
    await fetch(`${OLLAMA_STUB_URL}/__ctl`, { method: 'POST', body: JSON.stringify({ up: false }) });
  }
});

test('new session: model picker has families with versions (Opus 4.8 under Opus)', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await page.locator('[data-part="ns-model"]').click();
  const picker = page.locator('[data-part="model-picker"]');
  for (const f of ['opus', 'sonnet', 'haiku', 'fable']) await expect(picker.locator(`[data-family="${f}"]`)).toBeVisible();
  await picker.locator('[data-family="opus"]').hover();
  await page.locator('[data-part="model-sub"] [data-model="claude-opus-4-8"]').click();
  await expect(page.locator('[data-part="ns-model"]')).toHaveAttribute('data-value', 'claude-opus-4-8');
  await expect(page.locator('[data-part="ns-model"]')).toContainText('Opus 4.8');
  await page.locator('[data-part="ns-model"]').click();
  await page.locator('[data-part="model-picker"] [data-family="sonnet"] [data-part="model-row-main"]').click();
  await expect(page.locator('[data-part="ns-model"]')).toHaveAttribute('data-value', 'sonnet');
});
