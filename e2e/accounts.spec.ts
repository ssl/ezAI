import { expect, type Page, test } from '@playwright/test';
import type { Profile } from '../protocol/index.ts';
import { API_STUB_KEY, API_STUB_URL } from './env.ts';
import { choose, daemonRequest, e2eInfo, login, setFolder } from './helpers.ts';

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

test('API account: OpenRouter fills its address, the probe lists the models, the key is never shown again', async ({ page }) => {
  await expect(page.getByRole('heading', { level: 1, name: 'Accounts' })).toBeVisible();
  await expect(page.locator('[data-part="account-add"]')).toHaveText('Add account');
  await page.locator('[data-part="account-add"]').click();
  await expect(page.getByRole('dialog', { name: 'Add account' })).toBeVisible();
  await page.locator('[data-part="provider-option"][data-type="api"]').click();
  await page.locator('[data-part="account-name"]').fill('E2E Router');
  await choose(page, 'api-preset', 'openrouter');
  const base = page.locator('[data-part="api-base-url"]');
  await expect(base).toHaveValue('https://openrouter.ai/api/v1');
  const key = page.locator('[data-part="api-key"]');
  await expect(key).toHaveAttribute('type', 'password');
  await expect(key).toHaveAttribute('autocomplete', 'off');

  // a key typed for one provider is not carried to another, and neither is an address
  await key.fill('typed-for-openrouter');
  await choose(page, 'api-preset', 'custom');
  await expect(page.locator('[data-part="api-key"]')).toHaveValue('');
  await expect(base).toHaveValue('');
  await expect(page.locator('[data-part="account-name"]')).toHaveValue('E2E Router');
  await choose(page, 'api-preset', 'openrouter');

  await base.fill(`${API_STUB_URL}/api/v1`);
  await page.locator('[data-part="api-advanced"] summary').click();
  await expect(page.locator('[data-part="api-code-base-url"]')).toHaveValue('https://openrouter.ai/api');
  await page.locator('[data-part="api-code-base-url"]').fill(`${API_STUB_URL}/api`);
  const wrong = 'sk-or-wrong-key-0000000000';
  await key.fill(wrong);
  await page.locator('[data-part="api-probe"]').click();
  const found = page.locator('[data-part="api-models"]');
  await expect(found).toHaveClass(/ez-error/);
  await expect(found).toContainText('401');
  await expect(found).not.toContainText(wrong);
  await key.fill(API_STUB_KEY);
  await page.locator('[data-part="api-probe"]').click();
  await expect(found).toHaveText('2 models: stub/coder, stub/chatty');

  const keyField = await key.elementHandle();
  await page.locator('[data-part="api-save"]').click();
  await expect(page.locator('[data-part="account-panel"]')).toBeHidden();
  expect(await keyField?.evaluate((el) => (el as HTMLInputElement).value)).toBe('');
  await expect(row(page, 'e2e-router')).toContainText('API');
  await expect(row(page, 'e2e-router').locator('[data-part="window-note"]')).toHaveText('Pay per token');
  await expect(row(page, 'e2e-router').locator('.ez-meter')).toHaveCount(0);

  // the editor says a key is stored and never holds it
  await row(page, 'e2e-router').locator('[data-part="profile-edit"]').click();
  const sheet = page.locator('[data-part="sheet"]');
  await expect(sheet.locator('[data-part="api-key-replace"]')).toContainText('Key stored');
  await expect(sheet.locator('[data-part="api-key"]')).toHaveValue('');
  expect(await sheet.evaluate((el) => [...el.querySelectorAll('input, textarea')].map((i) => (i as HTMLInputElement).value))).not.toContain(
    API_STUB_KEY,
  );
  await expect(sheet).not.toContainText(API_STUB_KEY);
  await expect(sheet.locator('[data-part="account-relink"]')).toHaveCount(0);
  // an API account has nothing to sign in to, only a test
  await expect(sheet.getByRole('heading', { name: 'Sign-in' })).toHaveCount(0);
  await expect(sheet.locator('[data-part="profile-test"]')).toBeVisible();
  await expect(sheet.locator('[data-part="api-base-url"]')).toHaveValue(`${API_STUB_URL}/api/v1`);

  // a model the provider does not list, added by hand
  await sheet.locator('[data-part="api-models-manual"]').fill('stub/extra');
  await sheet.locator('[data-part="profile-save"]').click();
  await expect(sheet.locator('[data-part="profile-editor-msg"]')).toHaveText('Saved.');
  await page.locator('[data-part="sheet-close"]').click();
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'e2e-router');
  await page.locator('[data-part="ns-model"]').click();
  await expect(page.locator('[data-part="model-row"][data-model="stub/extra"]')).toBeVisible();
  await page.keyboard.press('Escape');

  await removeAccount(page, 'e2e-router');
});

test('API account: Custom asks for the protocol and takes an address of its own', async ({ page }) => {
  await page.locator('[data-part="account-add"]').click();
  await page.locator('[data-part="provider-option"][data-type="api"]').click();
  await page.locator('[data-part="account-name"]').fill('E2E Custom');
  await choose(page, 'api-preset', 'custom');
  await expect(page.locator('[data-part="api-base-url"]')).toHaveValue('');
  await page.locator('[data-part="api-probe"]').click();
  await expect(page.locator('[data-part="account-status"]')).toHaveText('Enter the base URL first.');
  // only Chat Completions can switch thinking off
  const thinking = page.locator('[data-part="field"]:has([data-part="api-thinking"])');
  await expect(thinking).toHaveJSProperty('hidden', false);
  await choose(page, 'api-protocol', 'anthropic');
  await expect(thinking).toHaveJSProperty('hidden', true);
  await choose(page, 'api-protocol', 'openai');
  await expect(thinking).toHaveJSProperty('hidden', false);
  await choose(page, 'api-protocol', 'anthropic');
  await expect(thinking).toHaveJSProperty('hidden', true);
  await page.locator('[data-part="api-advanced"] summary').click();
  await choose(page, 'api-images', 'yes');
  await page.locator('[data-part="api-base-url"]').fill(API_STUB_URL);
  await page.locator('[data-part="api-key"]').fill(API_STUB_KEY);
  await page.locator('[data-part="api-probe"]').click();
  await expect(page.locator('[data-part="api-models"]')).toHaveText('2 models: stub/coder, stub/chatty');
  await page.locator('[data-part="api-save"]').click();
  await expect(page.locator('[data-part="account-panel"]')).toBeHidden();
  await expect(row(page, 'e2e-custom')).toContainText('API');
  const added = (await daemonRequest('profiles.get', { id: 'e2e-custom' })) as Profile;
  expect([added.api?.protocol, added.api?.images, added.api?.thinking]).toEqual(['anthropic', true, undefined]);

  // the editor does not offer it either, so a save sends no thinking the daemon would refuse
  await row(page, 'e2e-custom').locator('[data-part="profile-edit"]').click();
  const sheet = page.locator('[data-part="sheet"]');
  await expect(sheet.locator('[data-part="api-base-url"]')).toBeVisible();
  await expect(sheet.locator('[data-part="field"]:has([data-part="api-thinking"])')).toBeHidden();
  await sheet.locator('[data-part="profile-save"]').click();
  await expect(sheet.locator('[data-part="profile-editor-msg"]')).toHaveText('Saved.');
  await page.locator('[data-part="sheet-close"]').click();
  await removeAccount(page, 'e2e-custom');
});

const apiCtl = (o: object) => fetch(`${API_STUB_URL}/__ctl`, { method: 'POST', body: JSON.stringify(o) });

test('API account: a vLLM server that refuses Codex runs code through Claude Code, and the editor tests it again', async ({ page }) => {
  // like vLLM 0.19: no key, and a developer message on /responses is refused
  await apiCtl({ key: null, responses: 'role' });
  try {
    await page.locator('[data-part="account-add"]').click();
    await page.locator('[data-part="provider-option"][data-type="api"]').click();
    await page.locator('[data-part="account-name"]').fill('E2E Box');
    await choose(page, 'api-preset', 'vllm');
    await page.locator('[data-part="api-base-url"]').fill(`${API_STUB_URL}/v1`);
    await page.locator('[data-part="api-advanced"] summary').click();
    await expect(page.locator('[data-part="api-code-engine"]')).toHaveAttribute('data-value', 'auto');
    await page.locator('[data-part="api-probe"]').click();
    const found = page.locator('[data-part="api-code-found"]');
    await expect(found).toHaveText('Chat via Chat Completions · code via Claude Code (Messages API)');
    await expect(page.locator('[data-part="api-code-engine"]')).toHaveAttribute('data-value', 'anthropic');
    await page.locator('[data-part="api-save"]').click();
    await expect(page.locator('[data-part="account-panel"]')).toBeHidden();
    // a server of one's own is not paid per token
    await expect(row(page, 'e2e-box')).toContainText('local');
    const added = (await daemonRequest('profiles.get', { id: 'e2e-box' })) as Profile;
    expect([added.api?.codeProtocol, added.api?.codeBaseUrl]).toEqual(['anthropic', API_STUB_URL]);

    // the server answers neither engine any more: the test says so, and saving leaves the account to chat
    await apiCtl({ responses: 'missing', countTokens: false });
    await row(page, 'e2e-box').locator('[data-part="profile-edit"]').click();
    const sheet = page.locator('[data-part="sheet"]');
    await expect(sheet.locator('[data-part="api-code-engine"]')).toHaveAttribute('data-value', 'anthropic');
    await sheet.locator('[data-part="api-code-test"]').click();
    await expect(sheet.locator('[data-part="api-code-found"]')).toContainText('no code sessions');
    await expect(sheet.locator('[data-part="api-code-engine"]')).toHaveAttribute('data-value', 'none');
    await sheet.locator('[data-part="profile-save"]').click();
    await expect(sheet.locator('[data-part="profile-editor-msg"]')).toHaveText('Saved.');
    const saved = (await daemonRequest('profiles.get', { id: 'e2e-box' })) as Profile;
    expect([saved.api?.code, saved.kinds.code.reason]).toEqual([false, 'no_code_api']);
    await page.locator('[data-part="sheet-close"]').click();
    await removeAccount(page, 'e2e-box');
  } finally {
    await apiCtl({ key: API_STUB_KEY, responses: 'ok', countTokens: true });
  }
});

test('API account: Codex speaks only Responses, so there is no wire API to pick', async ({ page }) => {
  await page.locator('[data-part="account-add"]').click();
  await page.locator('[data-part="provider-option"][data-type="api"]').click();
  await page.locator('[data-part="account-name"]').fill('E2E Wire');
  for (const preset of ['custom', 'lmstudio', 'vllm', 'openai']) {
    await choose(page, 'api-preset', preset);
    await expect(page.locator('[data-part="api-base-url"]')).toBeVisible();
    await expect(page.locator('[data-part="api-wire"]')).toHaveCount(0);
    await expect(page.locator('[data-part="api-code-base-url"]')).toHaveCount(0);
    const thinking = page.locator('[data-part="field"]:has([data-part="api-thinking"])');
    await expect(thinking).toHaveJSProperty('hidden', preset !== 'custom' && preset !== 'vllm');
  }
  await choose(page, 'api-preset', 'custom');
  await page.locator('[data-part="api-base-url"]').fill(`${API_STUB_URL}/v1`);
  await page.locator('[data-part="api-save"]').click();
  await expect(page.locator('[data-part="account-panel"]')).toBeHidden();
  const added = (await daemonRequest('profiles.get', { id: 'e2e-wire' })) as Profile;
  expect(added.api?.wireApi).toBe('responses');

  // an account set to Chat Completions before is moved back to Responses when it is saved
  await daemonRequest('profiles.update', { id: 'e2e-wire', wireApi: 'chat' });
  await page.reload();
  await row(page, 'e2e-wire').locator('[data-part="profile-edit"]').click();
  const sheet = page.locator('[data-part="sheet"]');
  await expect(sheet.locator('[data-part="api-base-url"]')).toBeVisible();
  await expect(sheet.locator('[data-part="api-wire"]')).toHaveCount(0);
  await sheet.locator('[data-part="profile-save"]').click();
  await expect(sheet.locator('[data-part="profile-editor-msg"]')).toHaveText('Saved.');
  const saved = (await daemonRequest('profiles.get', { id: 'e2e-wire' })) as Profile;
  expect([saved.api?.wireApi, saved.kinds.code.ok]).toEqual(['responses', true]);
  await page.locator('[data-part="sheet-close"]').click();
  await removeAccount(page, 'e2e-wire');
});

test('API account: images and thinking are set in the editor and reset to the default', async ({ page }) => {
  await daemonRequest('profiles.addApi', { preset: 'vllm', label: 'E2E Qwen', baseUrl: `${API_STUB_URL}/v1` });
  await page.reload();
  await row(page, 'e2e-qwen').locator('[data-part="profile-edit"]').click();
  const sheet = page.locator('[data-part="sheet"]');
  await expect(sheet.locator('[data-part="field"]:has([data-part="api-thinking"])')).toBeVisible();
  await choose(page, 'api-images', 'yes');
  await choose(page, 'api-thinking', 'off');
  await sheet.locator('[data-part="profile-save"]').click();
  await expect(sheet.locator('[data-part="profile-editor-msg"]')).toHaveText('Saved.');
  let saved = (await daemonRequest('profiles.get', { id: 'e2e-qwen' })) as Profile;
  expect([saved.api?.images, saved.api?.thinking, saved.kinds.chat.images]).toEqual([true, false, true]);
  await choose(page, 'api-images', 'auto');
  await choose(page, 'api-thinking', 'on');
  await sheet.locator('[data-part="profile-save"]').click();
  await expect(sheet.locator('[data-part="profile-editor-msg"]')).toHaveText('Saved.');
  saved = (await daemonRequest('profiles.get', { id: 'e2e-qwen' })) as Profile;
  expect([saved.api?.images, saved.api?.thinking, saved.kinds.chat.images]).toEqual([undefined, undefined, false]);
  await page.locator('[data-part="sheet-close"]').click();
  await removeAccount(page, 'e2e-qwen');
});

test('the providers to add are a tidy list: one row each, all the same width', async ({ page }) => {
  await page.goto('/#/accounts');
  await page.locator('[data-part="account-add"]').click();
  const options = page.locator('[data-part="provider-option"]');
  await expect(options.first()).toBeVisible();
  const boxes = await options.evaluateAll((els) =>
    els
      .map((el) => el.getBoundingClientRect())
      .map((r) => ({ left: Math.round(r.left), width: Math.round(r.width), top: r.top, bottom: r.bottom })),
  );
  expect(boxes.length).toBeGreaterThan(3);
  expect(new Set(boxes.map((b) => b.left)).size).toBe(1);
  expect(new Set(boxes.map((b) => b.width)).size).toBe(1);
  for (const [i, b] of boxes.entries()) if (i > 0) expect(b.top).toBeGreaterThanOrEqual(boxes[i - 1]?.bottom ?? 0);
});

test('the add sheet keeps its buttons in the foot like every sheet, and asks before a typed key is thrown away', async ({ page }) => {
  await page.locator('[data-part="account-add"]').click();
  const foot = page.locator('[data-part="sheet-foot"]');
  await expect(foot.locator('[data-part="account-start"]')).toBeVisible();
  await expect(foot.locator('[data-part="account-cancel"]')).toHaveText('Cancel');
  await page.locator('[data-part="provider-option"][data-type="api"]').click();
  await expect(foot.locator('[data-part="api-probe"]')).toBeVisible();
  await expect(foot.locator('[data-part="api-save"]')).toBeVisible();
  await expect(page.locator('[data-part="account-panel"] [data-part="field"]').first()).toBeVisible();

  // nothing typed: a click beside the sheet closes it at once
  await page.locator('[data-part="sheet-scrim"]').click({ position: { x: 10, y: 10 } });
  await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);

  await page.locator('[data-part="account-add"]').click();
  await page.locator('[data-part="provider-option"][data-type="api"]').click();
  await page.locator('[data-part="api-key"]').fill('sk-typed-0000');
  await page.locator('[data-part="sheet-scrim"]').click({ position: { x: 10, y: 10 } });
  await expect(page.locator('dialog[open]')).toContainText('Discard changes?');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-part="api-key"]')).toHaveValue('sk-typed-0000');
  await page.locator('[data-part="account-cancel"]').click();
  await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);
});

test('the account sheet asks before an edited name is thrown away, and not after it was saved', async ({ page }) => {
  await row(page, 'work').locator('[data-part="profile-edit"]').click();
  const label = page.locator('[data-part="profile-label"]');
  await label.fill('Work 2');
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toContainText('Discard changes?');
  await page.locator('dialog[open] [data-part="dialog-confirm"]').click();
  await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);

  await row(page, 'work').locator('[data-part="profile-edit"]').click();
  await label.fill('Work 2');
  await page.locator('[data-part="profile-save"]').click();
  await expect(page.locator('[data-part="profile-editor-msg"]')).toHaveText('Saved.');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);
  await daemonRequest('profiles.update', { id: 'work', label: 'Work' });
});
