// Chat or Code at New: offered per account and model, with the reason when one is off.
import { expect, type Page, test } from '@playwright/test';
import { OLLAMA_STUB_URL } from './env.ts';
import { choose, daemonRequest, e2eInfo, login, setFolder } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

const ollamaCtl = (o: object) => fetch(`${OLLAMA_STUB_URL}/__ctl`, { method: 'POST', body: JSON.stringify(o) });
const option = (page: Page, kind: 'chat' | 'code') => page.locator(`[data-part="ns-kind-option"][data-kind="${kind}"]`);
const note = (page: Page) => page.locator('[data-part="ns-kind-note"]');

async function pickModel(page: Page, id: string) {
  await page.locator('[data-part="ns-model"]').click();
  await page.locator(`[data-part="model-row"][data-model="${id}"]`).click();
}

test('an API account offers Chat and Code; a model without tools turns Code off and says why', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'router');
  await expect(option(page, 'chat')).toBeEnabled();
  await expect(option(page, 'code')).toBeEnabled();
  await option(page, 'code').click();
  await expect(option(page, 'code')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-part="ns-cwd"]')).toBeVisible();
  // effort is not sent to providers other than Anthropic and OpenAI
  await expect(page.locator('[data-part="ns-effort"]')).toBeHidden();

  await page.locator('[data-part="ns-model"]').click();
  const chatty = page.locator('[data-part="model-row"][data-model="stub/chatty"]');
  await expect(chatty).toHaveAttribute('data-unavailable', 'true');
  await expect(chatty.locator('[data-part="model-row-hint"]')).toHaveText("This model can't use tools");
  await expect(page.locator('[data-part="model-row"][data-model="stub/coder"]')).not.toHaveAttribute('data-unavailable', /.*/);
  await chatty.click();
  await expect(option(page, 'chat')).toHaveAttribute('aria-pressed', 'true');
  await expect(option(page, 'code')).toBeDisabled();
  await expect(note(page)).toHaveText("This model can't use tools");
  await expect(page.locator('[data-part="ns-cwd"]')).toBeHidden();

  // back on a model with tools, the choice of Code holds again
  await pickModel(page, 'stub/coder');
  await expect(option(page, 'code')).toHaveAttribute('aria-pressed', 'true');
  await expect(option(page, 'code')).toBeEnabled();
  await expect(note(page)).toBeHidden();
});

test('a chat on an API account streams the reply of the provider; the mode pill stays away', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'router');
  await option(page, 'chat').click();
  await pickModel(page, 'stub/coder');
  await page.locator('[data-part="ns-prompt"]').fill('hello api');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hello api');
  await expect(page.locator('[data-part="mode-pill"]')).toBeHidden();
  await expect(page.locator('[data-part="effort-pill"]')).toBeHidden();
});

test('a code session on an API account offers only the models that can run code, and no effort', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'router');
  await option(page, 'code').click();
  await pickModel(page, 'stub/coder');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill('code on the api');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: code on the api');
  await expect(page.locator('[data-part="mode-pill"]')).toBeVisible();
  await expect(page.locator('[data-part="effort-pill"]')).toBeHidden();
  await page.locator('[data-part="model-pill"]').click();
  await expect(page.locator('[data-part="model-row"][data-model="stub/coder"]')).toBeVisible();
  await expect(page.locator('[data-part="model-row"][data-model="stub/chatty"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
});

test('the kind is remembered per account', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'router');
  await option(page, 'chat').click();
  await choose(page, 'ns-profile', 'personal');
  await expect(option(page, 'code')).toHaveAttribute('aria-pressed', 'true');
  await choose(page, 'ns-profile', 'router');
  await expect(option(page, 'chat')).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(page.locator('[data-part="ns-profile"]')).toContainText('Router');
  await expect(option(page, 'chat')).toHaveAttribute('aria-pressed', 'true');
});

test('Ollama offers Code for a model with tools, and says why not for the others', async ({ page }) => {
  await ollamaCtl({
    up: true,
    models: ['stub-coder:1b', 'stub-notools:1b', 'stub-small:1b'],
    show: {
      'stub-notools:1b': { capabilities: ['completion'], contextLength: 131_072 },
      'stub-small:1b': { capabilities: ['completion', 'tools'], contextLength: 4096 },
    },
  });
  try {
    await page.goto('/#/new');
    await choose(page, 'ns-profile', 'local');
    await pickModel(page, 'stub-notools:1b');
    await expect(option(page, 'code')).toBeDisabled();
    await expect(note(page)).toHaveText("This model can't use tools");
    await pickModel(page, 'stub-small:1b');
    await expect(option(page, 'code')).toBeDisabled();
    await expect(note(page)).toHaveText('Context window too small for code: 4,096 of 32,768 tokens');
    await pickModel(page, 'stub-coder:1b');
    await expect(option(page, 'code')).toBeEnabled();
    await option(page, 'code').click();
    await setFolder(page, e2eInfo().work);
    await page.locator('[data-part="ns-prompt"]').fill('code on ollama');
    await page.locator('[data-part="ns-submit"]').click();
    await expect(page).toHaveURL(/#\/s\//);
    await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: code on ollama');
    await expect(page.locator('[data-part="mode-pill"]')).toBeVisible();
  } finally {
    await ollamaCtl({ up: false, models: [], show: {} });
  }
});

test('ChatGPT has no chat: Chat is off and the note says why', async ({ page }) => {
  await page.goto('/#/accounts');
  await page.locator('[data-part="account-add"]').click();
  await page.locator('[data-part="provider-option"][data-type="chatgpt"]').click();
  await page.locator('[data-part="account-name"]').fill('E2E Kinds');
  await page.locator('[data-part="account-start"]').click();
  await expect(page.locator('[data-part="account-panel"]')).toBeHidden();
  try {
    await page.goto('/#/new');
    await choose(page, 'ns-profile', 'e2e-kinds');
    await expect(option(page, 'chat')).toBeDisabled();
    await expect(option(page, 'chat')).toHaveAttribute('title', 'ChatGPT has no chat without tools; use Code');
    await expect(option(page, 'code')).toHaveAttribute('aria-pressed', 'true');
    await expect(note(page)).toHaveText('ChatGPT has no chat without tools; use Code');
  } finally {
    await daemonRequest('profiles.remove', { id: 'e2e-kinds' });
  }
});

test('screenshots: the add-API sheet and New with the toggle, in both themes', async ({ page }) => {
  try {
    for (const theme of ['default-dark', 'default-light']) {
      await daemonRequest('settings.update', { theme });
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.goto('/#/new');
      await choose(page, 'ns-profile', 'router');
      await pickModel(page, 'stub/chatty');
      await expect(note(page)).toHaveText("This model can't use tools");
      await page.screenshot({ path: test.info().outputPath(`new-session-kind-${theme}.png`), animations: 'disabled' });
      await page.goto('/#/accounts');
      await page.locator('[data-part="account-add"]').click();
      await page.locator('[data-part="provider-option"][data-type="api"]').click();
      await choose(page, 'api-preset', 'openrouter');
      await page.locator('[data-part="account-name"]').fill('Router 2');
      await page.locator('[data-part="api-advanced"] summary').click();
      await page.screenshot({ path: test.info().outputPath(`add-api-${theme}.png`), animations: 'disabled' });
      await page.locator('[data-part="account-cancel"]').click();
    }
  } finally {
    await daemonRequest('settings.update', { theme: 'default-dark' });
  }
});
