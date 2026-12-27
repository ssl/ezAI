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

test('store: the fit on this 24 GB Mac, filters by use, fit and name, kept in the address', async ({ page }) => {
  await ollamaCtl({ up: true, models: [] });
  try {
    await page.goto('/#/models');
    const store = page.locator('[data-section="store"]');
    const item = (name: string) => store.locator(`[data-part="store-item"][data-model="${name}"]`);
    await expect(store.locator('[data-part="store-hardware"]')).toHaveText('Apple M9, 24 GB memory, 16 GB for models, 500 GB free');
    await expect(store).toHaveAttribute('data-source', 'live');
    await expect(item('gemma4:e4b').locator('[data-part="store-fit-state"]')).toHaveText('Runs well');
    await expect(item('qwen3.8:27b').locator('[data-part="store-fit-state"]')).toHaveText('Tight');
    await expect(item('gpt-oss:120b').locator('[data-part="store-fit-state"]')).toHaveText('Too big');
    await expect(item('gpt-oss:120b').locator('[data-part="store-get"]')).toBeDisabled();
    await expect(item('gemma4:e4b').locator('[data-part="store-size"]')).toHaveText('6.6–9.5 GB');
    await expect(item('gemma4:e4b').locator('[data-part="store-cap"]')).toHaveText(['tools', 'vision', 'thinking']);
    await expect(store.locator('[data-part="store-pick"]')).toHaveCount(3);
    await expect(store.locator('[data-part="store-pick"][data-use="code"]')).toHaveAttribute('data-model', 'mimo-v2.6:9b');

    await store.locator('[data-part="store-use"] [data-value="code"]').click();
    await expect(page).toHaveURL(/#\/models\?use=code$/);
    await expect(item('qwen3-coder-next')).toBeVisible();
    await expect(item('gemma4:e4b')).toHaveCount(0);
    await store.locator('[data-part="store-fit"]').click();
    await expect(item('qwen3-coder-next')).toHaveCount(0);
    for (const fit of await store.locator('[data-part="store-item"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-fit'))))
      expect(fit).toBe('runs');
    await store.locator('[data-part="store-use"] [data-value="vision"]').click();
    await store.locator('[data-part="store-search"]').fill('qwen3-vl');
    await expect(store.locator('[data-part="store-item"]')).toHaveCount(1);
    await expect(item('qwen3-vl:8b')).toBeVisible();
    await store.locator('[data-part="store-search"]').fill('nothing-like-this');
    await expect(store.locator('[data-part="store-empty"]')).toHaveText('No models match.');

    await store.locator('[data-part="store-search"]').fill('qwen3-vl');
    await page.reload();
    await expect(page.locator('[data-part="store-search"]')).toHaveValue('qwen3-vl');
    await expect(page.locator('[data-part="store-use"] [data-value="vision"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-part="store-fit"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-section="store"] [data-part="store-item"]')).toHaveCount(1);
  } finally {
    await ollamaCtl({ up: false, models: [] });
  }
});

test('store: Download pulls that name, shows the progress, then Installed; an installed model says so', async ({ page }) => {
  await ollamaCtl({ up: true, models: ['qwen3-coder-next:latest'] });
  try {
    await page.goto('/#/models');
    const store = page.locator('[data-section="store"]');
    await expect(store.locator('[data-part="store-item"][data-model="qwen3-coder-next"]')).toHaveAttribute('data-installed', 'true');
    await expect(store.locator('[data-part="store-item"][data-model="qwen3-coder-next"] [data-part="store-get"]')).toHaveText('Installed');
    const row = store.locator('[data-part="store-item"][data-model="gemma4:e2b"]');
    await row.locator('[data-part="store-get"]').click();
    await expect(page.locator('[data-part="pull-item"][data-model="gemma4:e2b"]')).toBeVisible();
    await expect(row.locator('[data-part="store-get"]')).toHaveText('Installed');
    await expect(row.locator('[data-part="store-get"]')).toBeDisabled();
    await expect(page.locator('[data-part="local-model-row"][data-model="gemma4:e2b"]')).toBeVisible();
    const { pulls } = await (await ollamaCtl({})).json();
    expect(pulls.at(-1)).toBe('gemma4:e2b');
    // the sheet suggests the picks for this computer
    await page.locator('[data-part="models-pull-open"]').click();
    await expect(page.locator('[data-part="pull-suggestion"]')).toHaveText(['gpt-oss:20b', 'mimo-v2.6:9b', 'gemma4:e4b']);
  } finally {
    await ollamaCtl({ up: false, models: [] });
  }
});

test('new session: a Claude account lists its models as Claude Code does, the older ones behind More models', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await expect(page.locator('[data-part="ns-model"]')).toHaveAttribute('data-value', 'claude-sonnet-5-5');
  await page.locator('[data-part="ns-model"]').click();
  const picker = page.locator('[data-part="model-picker"]');
  await expect(picker.locator(':scope > [data-part="model-row"] [data-part="model-row-label"]')).toHaveText([
    'Sonnet 5.5',
    'Opus 5.6',
    'Opus 5.5',
    'Sonnet 5.6',
    'Fable 5.2',
    'Haiku 5.5',
    'More models',
  ]);
  await expect(picker.locator('[data-family]')).toHaveCount(0);
  await picker.locator('[data-section="more"]').hover();
  await page.locator('[data-part="model-sub"] [data-model="claude-opus-4-8"]').click();
  await expect(page.locator('[data-part="ns-model"]')).toHaveAttribute('data-value', 'claude-opus-4-8');
  await expect(page.locator('[data-part="ns-model"]')).toContainText('Opus 4.8');
  await page.locator('[data-part="ns-model"]').click();
  await expect(picker.locator('[data-section="more"]')).toHaveAttribute('data-active', 'true');
  await expect(picker.locator('[data-section="more"] [data-part="model-row-hint"]')).toHaveText('Opus 4.8');
  await picker.locator('[data-model="claude-opus-5-6"]').click();
  await expect(page.locator('[data-part="ns-model"]')).toHaveAttribute('data-value', 'claude-opus-5-6');
});

test('Hugging Face: search, choose a build and see what it would be', async ({ page }) => {
  await ollamaCtl({ up: true, models: ['hf.co/acme/chat-GGUF:Q8_0'] });
  try {
    await page.goto('/#/models');
    await page.locator('[data-part="models-from"] [data-value="hf"]').click();
    await expect(page.locator('[data-section="store"]')).toBeHidden();
    const search = page.locator('[data-section="more"] [data-part="hf-search"]');
    await search.fill('nothing like it');
    await expect(page.locator('[data-section="more"] [data-part="store-empty"]')).toBeVisible();
    await search.fill('https://huggingface.co/acme/chat-GGUF');
    const row = page.locator('[data-part="hf-item"][data-repo="acme/chat-GGUF"]');
    await expect(row).toContainText('9B, 128K context, vision, 5K downloads, acme-license');
    await expect(page).toHaveURL(/from=hf.*hq=/);
    await row.locator('[data-part="hf-open"]').click();
    await expect(row.locator('[data-part="hf-build"]')).toContainText('Q4_K_M');
    await expect(row.locator('[data-part="hf-fit"]')).toHaveText('Runs well');
    await expect(row.locator('[data-part="hf-get"]')).toHaveText('Download');
    await row.locator('[data-part="hf-build"]').click();
    await page.locator('[data-part="choice-menu"]').getByText('Q8_0').click();
    await expect(row.locator('[data-part="hf-get"]')).toHaveText('Installed');
    await expect(row.locator('[data-part="hf-get"]')).toBeDisabled();
  } finally {
    await ollamaCtl({ up: false, models: [] });
  }
});
