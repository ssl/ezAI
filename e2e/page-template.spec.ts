// Every page outside a session follows web/core/page.js: a title without a lead line, the action once, the head in one place.
import { expect, test } from '@playwright/test';
import { login } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

const PAGES = ['models', 'agents', 'routines', 'usage', 'memory', 'mcp', 'skills', 'prompts', 'settings', 'accounts'];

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

test('New sits on the template, no shell title above its own', async ({ page }) => {
  await page.goto('/#/new');
  await expect(page.locator('[data-part="header"]')).toBeHidden();
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
});

test('Files keeps its own layout: no visible title, the tree and the editor pane side by side', async ({ page }) => {
  await page.goto('/#/files');
  await expect(page.locator('[data-part="header"]')).toBeHidden();
  // a heading for screen readers only
  const heading = page.getByRole('heading', { level: 1, name: 'Files' });
  await expect(heading).toHaveCount(1);
  expect((await heading.boundingBox())?.height).toBeLessThanOrEqual(1);
  await expect(page.locator('[data-part="page"]')).toHaveCount(0);
  await expect(page.locator('[data-part="file-editor"]')).toBeVisible();
  await expect(page.locator('[data-part="editor-placeholder"]')).toBeVisible();
});

test('the Ollama-off state is a state line with its actions, no paragraphs', async ({ page }) => {
  await page.goto('/#/models');
  const down = page.locator('[data-part="models-down"]');
  await expect(down).toBeVisible();
  await expect(down.locator('[data-part="page-empty"] > p')).toHaveText("Ollama isn't running");
  await expect(down.locator('p:visible')).toHaveCount(1);
  await expect(down.locator('[data-part="ollama-setup"]')).toBeVisible();
});
