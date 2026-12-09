// Every page outside a session follows web/core/page.js: a title without a lead line, the action once, the head in one place.
import { expect, type Page, test } from '@playwright/test';
import { login } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

const PAGES = ['files', 'models', 'agents', 'routines', 'usage', 'memory', 'mcp', 'skills', 'prompts', 'settings', 'accounts'];
const h1Left = async (page: Page) => Math.round((await page.locator('[data-part="page-head"] h1').boundingBox())?.x ?? -1);

test('a page head holds the title and the actions, no line of prose', async ({ page }) => {
  for (const key of PAGES) {
    await page.goto(`/#/${key}`);
    const title = page.locator(`[data-part="page"][data-page="${key}"] [data-part="page-title"]`);
    await expect(title.locator('h1')).toBeVisible();
    await expect(title.locator('p')).toHaveCount(0);
  }
});

test('an empty page shows its main action once: in the head, not again in the empty state', async ({ page }) => {
  for (const [key, action] of [
    ['memory', 'memory-new'],
    ['prompts', 'prompts-new'],
    ['skills', 'skills-new'],
    ['mcp', 'mcp-new'],
    ['agents', 'agent-add'],
    ['routines', 'routine-new'],
  ]) {
    await page.goto(`/#/${key}`);
    await expect(page.locator(`[data-part="page-empty"][data-empty="${key}"]`)).toBeVisible();
    await expect(page.locator(`[data-part="page-head"] [data-part="${action}"]`)).toBeVisible();
    await expect(page.locator('[data-part="page-empty"] button')).toHaveCount(0);
  }
});

test('Files and New sit on the template: the title where every page has it, no shell title above it', async ({ page }) => {
  await page.goto('/#/memory');
  const left = await h1Left(page);
  await page.goto('/#/files');
  expect(await h1Left(page)).toBe(left);
  await page.goto('/#/new');
  await expect(page.locator('[data-part="header"]')).toBeHidden();
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
});

test('Files: an empty folder says so in the empty state, and the editor pane waits for a file', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/files');
  await page.locator('[data-part="files-new-folder"]').click();
  await page.locator('dialog[open] input').fill('template-empty');
  await page.locator('dialog[open] input').press('Enter');
  await page.locator('[data-part="file-row"][data-name="template-empty"] [data-part="file-open"]').click();
  await expect(page.locator('[data-part="page-empty"][data-empty="files"]')).toBeVisible();
  await expect(page.locator('[data-part="file-editor"]')).toBeHidden();
  await page.locator('[data-part="files-up"]').click();
  await page.locator('[data-part="file-row"][data-name="template-empty"] [data-part="file-delete"]').click();
  await page.locator('dialog[open] [data-part="dialog-confirm"]').click();
});

test('the Ollama-off state is a state line with its actions, no paragraphs', async ({ page }) => {
  await page.goto('/#/models');
  const down = page.locator('[data-part="models-down"]');
  await expect(down).toBeVisible();
  await expect(down.locator('[data-part="page-empty"] > p')).toHaveText("Ollama isn't running");
  await expect(down.locator('p:visible')).toHaveCount(1);
  await expect(down.locator('[data-part="ollama-setup"]')).toBeVisible();
});
