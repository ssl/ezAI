import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { choose, e2eInfo, login, setFolder } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('files: create, edit, save, reload; traversal refused', async ({ page }) => {
  const { work } = e2eInfo();
  mkdirSync(work, { recursive: true });
  await page.goto('/#/files');
  await expect(page.locator('[data-part="files-view"]')).toBeVisible();
  await page.locator('[data-part="files-new-file"]').click();
  await page.locator('#session-prompt-input').fill('note-e2e.txt');
  await page.locator('#session-prompt-input').press('Enter');
  const ta = page.locator('[data-part="editor-textarea"]');
  await expect(ta).toBeVisible();
  await ta.fill('hello from e2e');
  await page.locator('[data-part="editor-save"]').click();
  await expect(page.locator('[data-part="editor-saved"]')).not.toBeEmpty();
  expect(readFileSync(join(work, 'note-e2e.txt'), 'utf8')).toBe('hello from e2e');
  await page.reload();
  await page.locator('[data-part="file-row"][data-name="note-e2e.txt"] [data-part="file-open"]').click();
  await expect(page.locator('[data-part="editor-textarea"]')).toHaveValue('hello from e2e');

  await page.locator('[data-part="files-new-file"]').click();
  await page.locator('#session-prompt-input').fill('../escape-e2e.txt');
  await page.locator('#session-prompt-input').press('Enter');
  await expect(page.locator('[data-part="files-error"]').first()).toBeVisible();
});

test('files: opening a file shows no stray "null" and no open-here buttons', async ({ page }) => {
  const { work } = e2eInfo();
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'stray-null-e2e.txt'), 'plain text\n');
  await page.goto('/#/files');
  await expect(page.locator('[data-part="file-tree"]')).toBeVisible();
  await expect(page.locator('[data-part="open-terminal-here"], [data-part="new-session-here"]')).toHaveCount(0);
  await page.locator('[data-part="file-row"][data-name="stray-null-e2e.txt"] [data-part="file-open"]').click();
  await expect(page.locator('[data-part="editor-textarea"]')).toHaveValue('plain text\n');
  await expect(page.locator('[data-part="file-editor"]')).not.toContainText(/^\s*null/);
  expect(
    await page.locator('[data-part="editor-body"]').evaluate((el) => el.firstChild?.nodeType === 3 && el.firstChild.textContent === 'null'),
  ).toBe(false);
});

test('a file path in a reply is clickable and opens the file as a preview', async ({ page, context }) => {
  writeFileSync(join(e2eInfo().work, 'mockup.html'), '<h1 id="x">hello mockup</h1>');
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill('open `mockup.html` and `no words`');
  await page.locator('[data-part="ns-submit"]').click();
  const link = page.locator('[data-part="message-assistant"] code[data-file="mockup.html"]');
  await expect(link).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-part="message-assistant"] code[data-file]')).toHaveCount(1); // plain code stays plain
  const popup = context.waitForEvent('page');
  await link.click();
  const p = await popup;
  await expect(p.locator('#x')).toHaveText('hello mockup');
  expect(p.url()).toMatch(/\/preview\/[0-9a-f]{24}\/mockup\.html$/);
});

test('files: a link in rendered markdown opens the linked file in its folder', async ({ page }) => {
  const { work } = e2eInfo();
  mkdirSync(join(work, 'md-links-e2e', 'sub'), { recursive: true });
  writeFileSync(join(work, 'md-links-e2e', 'start.md'), 'See [the note](sub/note.md).\n');
  writeFileSync(join(work, 'md-links-e2e', 'sub', 'note.md'), 'the note itself\n');
  await page.goto('/#/files');
  await page.locator('[data-part="file-row"][data-name="md-links-e2e"] [data-part="file-open"]').click();
  await page.locator('[data-part="file-row"][data-name="start.md"] [data-part="file-open"]').click();
  const editor = page.locator('[data-part="file-editor"]');
  await expect(editor.locator('[data-part="editor-textarea"]')).toHaveValue('See [the note](sub/note.md).\n');
  await editor.locator('[data-part="editor-view"]').click();
  await editor.locator('[data-part="editor-rendered"] a').click();
  await expect(editor.locator('[data-part="editor-title"]')).toHaveText('note.md');
  await expect(page.locator('[data-part="file-row"][data-name="note.md"]')).toHaveAttribute('data-current', 'true');
  await expect(page).toHaveURL(/#\/files$/);
});
