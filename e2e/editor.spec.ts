import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { E2E_DIR } from './env.ts';
import { e2eInfo, login, startSession } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

/** Starts a session whose reply names `file`, and clicks that name. */
async function openFromChat(page: Page, file: string) {
  await startSession(page, `look at \`${file}\``);
  const link = page.locator(`[data-part="message-assistant"] code[data-file="${file}"]`);
  await expect(link).toBeVisible({ timeout: 10_000 });
  await link.click();
}

/** Makes sure the next write to `path` gets another mtime than the one the editor read. */
function touchLater(path: string) {
  const later = new Date(statSync(path).mtimeMs + 5000);
  utimesSync(path, later, later);
}

test('a text file from a chat opens in the editor; typing marks it unsaved; Ctrl+S and the button write the file', async ({ page }) => {
  const file = join(e2eInfo().work, 'editor-a.js');
  writeFileSync(file, 'const a = 1;\nfunction two() {\n  return 2;\n}\n');
  await openFromChat(page, 'editor-a.js');

  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  await expect(ta).toHaveValue('const a = 1;\nfunction two() {\n  return 2;\n}\n');
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"][data-active="true"]')).toHaveText('editor-a.js');
  await expect(pane.locator('[data-part="editor-gutter"]')).toHaveText('1\n2\n3\n4\n5');
  await expect(pane.locator('[data-part="code-editor"]')).toHaveAttribute('data-paint', 'code');
  await expect(pane.locator('[data-part="editor-highlight"] .hljs-keyword').first()).toHaveText('const');
  const [box, paint] = await Promise.all([ta.boundingBox(), pane.locator('[data-part="editor-highlight"]').boundingBox()]);
  expect(paint).toEqual(box);

  await ta.focus();
  await ta.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(41, 41)); // after "  return 2;"
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('let b;');
  await expect(ta).toHaveValue('const a = 1;\nfunction two() {\n  return 2;\n    let b;\n}\n');
  await expect(pane.locator('[data-part="editor-gutter"]')).toHaveText('1\n2\n3\n4\n5\n6');
  await expect(pane.locator('[data-part="editor-highlight"]')).toHaveText(/let b;/);
  await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'true');
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"]')).toHaveAttribute('data-dirty', 'true');

  await page.keyboard.press('ControlOrMeta+s');
  await expect(pane.locator('[data-part="editor-saved"]')).not.toBeEmpty();
  await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'false');
  expect(readFileSync(file, 'utf8')).toBe('const a = 1;\nfunction two() {\n  return 2;\n    let b;\n}\n');

  await ta.fill('// rewritten\n');
  await pane.locator('[data-part="editor-save"]').click();
  await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'false');
  expect(readFileSync(file, 'utf8')).toBe('// rewritten\n');

  await pane.locator('[data-part="side-tab-close"]').click();
  await expect(pane).toHaveCount(0);
});

test('editor: a long file scrolls as one, and the caret stays in view while typing', async ({ page }) => {
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(e2eInfo().work, 'editor-long.txt'), lines.join('\n'));
  await openFromChat(page, 'editor-long.txt');
  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  await expect(ta).toHaveValue(/line 400$/);
  const scroller = pane.locator('[data-part="code-editor"]');
  await expect(scroller).toHaveAttribute('data-paint', 'text'); // no language: line numbers, no colours
  // the text box is as tall as its text; the box around it scrolls
  expect(await ta.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
  expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight * 2)).toBe(true);
  await ta.focus();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('!');
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(1000);
  expect(await ta.evaluate((el) => el.scrollTop)).toBe(0);
});

test('editor: a file that changed on disk is not overwritten silently; reload or overwrite', async ({ page }) => {
  const file = join(e2eInfo().work, 'editor-conflict.txt');
  writeFileSync(file, 'first');
  await openFromChat(page, 'editor-conflict.txt');
  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  await expect(ta).toHaveValue('first');
  const conflict = pane.locator('[data-part="editor-conflict"]');
  await expect(conflict).toBeHidden();

  await ta.fill('mine');
  writeFileSync(file, 'theirs');
  touchLater(file);
  await pane.locator('[data-part="editor-save"]').click();
  await expect(conflict).toBeVisible();
  expect(readFileSync(file, 'utf8')).toBe('theirs');

  await conflict.locator('[data-part="editor-reload"]').click();
  await expect(ta).toHaveValue('theirs');
  await expect(conflict).toBeHidden();

  await ta.fill('mine again');
  writeFileSync(file, 'theirs again');
  touchLater(file);
  await pane.locator('[data-part="editor-save"]').click();
  await expect(conflict).toBeVisible();
  await conflict.locator('[data-part="editor-overwrite"]').click();
  await expect(conflict).toBeHidden();
  await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'false');
  expect(readFileSync(file, 'utf8')).toBe('mine again');
});

test('editor: markdown switches between editing and the rendered text; the button to Files shows the file there', async ({ page }) => {
  writeFileSync(join(e2eInfo().work, 'TODO-e2e.md'), '# Plans\n\n- one\n');
  await openFromChat(page, 'TODO-e2e.md');
  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  await expect(ta).toHaveValue('# Plans\n\n- one\n');
  const view = pane.locator('[data-part="editor-view"]');
  await expect(view).toHaveAttribute('data-view', 'edit');
  const rendered = pane.locator('[data-part="editor-rendered"]');
  await expect(rendered).toBeHidden();

  await ta.fill('# Plans\n\n- one\n- two\n');
  await view.click();
  await expect(view).toHaveAttribute('data-view', 'rendered');
  await expect(rendered.locator('h1')).toHaveText('Plans');
  await expect(rendered.locator('li')).toHaveText(['one', 'two']);
  await expect(ta).toBeHidden();
  await view.click();
  await expect(ta).toBeVisible();
  await expect(ta).toHaveValue('# Plans\n\n- one\n- two\n');
  await pane.locator('[data-part="editor-save"]').click();
  await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'false');

  await pane.locator('[data-part="editor-reveal"]').click();
  await expect(page).toHaveURL(/#\/files\?path=/);
  await expect(page.locator('[data-part="file-row"][data-name="TODO-e2e.md"]')).toHaveAttribute('data-current', 'true');
  await expect(page.locator('[data-part="file-editor"] [data-part="editor-textarea"]')).toHaveValue('# Plans\n\n- one\n- two\n');
  await expect(page.locator('[data-part="file-editor"] [data-part="editor-reveal"]')).toHaveCount(0);
});

test('editor: an html file still opens as a page, with its source in a tab; two files get two tabs', async ({ page, context }) => {
  writeFileSync(join(e2eInfo().work, 'page-e2e.html'), '<h1 id="x">hello page</h1>');
  writeFileSync(join(e2eInfo().work, 'other-e2e.json'), '{"a": 1}\n');
  await startSession(page, 'see `page-e2e.html` and `other-e2e.json`');
  const html = page.locator('[data-part="message-assistant"] code[data-file="page-e2e.html"]');
  await expect(html).toBeVisible({ timeout: 10_000 });
  const popup = context.waitForEvent('page');
  await html.click();
  const preview = await popup;
  await expect(preview.locator('#x')).toHaveText('hello page');
  expect(preview.url()).toMatch(/\/preview\/[0-9a-f]{24}\/page-e2e\.html$/);

  const pane = page.locator('[data-part="side-pane"]');
  await expect(pane.locator('[data-part="editor-textarea"]')).toHaveValue('<h1 id="x">hello page</h1>');
  const again = context.waitForEvent('page');
  await pane.locator('[data-part="editor-preview"]').click();
  await expect((await again).locator('#x')).toHaveText('hello page');

  await page.locator('[data-part="message-assistant"] code[data-file="other-e2e.json"]').click();
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"]')).toHaveText(['page-e2e.html', 'other-e2e.json']);
  await expect(pane.locator('[data-part="editor-textarea"]')).toHaveValue('{"a": 1}\n');
  await pane.locator('[data-part="side-tab-select"]').first().click();
  await expect(pane.locator('[data-part="editor-textarea"]')).toHaveValue('<h1 id="x">hello page</h1>');
  await page.locator('[data-part="message-assistant"] code[data-file="other-e2e.json"]').click();
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"]')).toHaveCount(2);
  await expect(pane.locator('[data-part="side-tab"][data-active="true"]')).toHaveText('other-e2e.json');

  // roving tabindex: Tab stops on the active tab only, the arrows reach the other
  const select = pane.locator('[data-part="side-tab-select"]');
  await expect(select.nth(1)).toHaveAttribute('tabindex', '0');
  await expect(select.first()).toHaveAttribute('tabindex', '-1');
  await select.nth(1).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(select.first()).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(select.nth(1)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(select.first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(pane.locator('[data-part="side-tab"][data-active="true"]')).toHaveText('page-e2e.html');
});

test('editor: going to another screen with unsaved text asks first; no keeps everything, yes drops the text', async ({ page }) => {
  const file = join(e2eInfo().work, 'editor-leave.txt');
  writeFileSync(file, 'on disk');
  await openFromChat(page, 'editor-leave.txt');
  const session = page.url();
  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  await expect(ta).toHaveValue('on disk');
  await ta.fill('typed, not saved');

  const dialog = page.locator('[data-part="session-dialog"]');
  await page.locator('[data-part="nav-link"][href="#/settings"]').click();
  await expect(dialog.locator('[data-part="session-dialog-text"]')).toHaveText(/\S/);
  expect(page.url()).toBe(session);
  await dialog.locator('[data-part="session-dialog-actions"] button:not([data-part="dialog-confirm"])').click();
  await expect(dialog).toHaveCount(0);
  expect(page.url()).toBe(session);
  await expect(ta).toHaveValue('typed, not saved');
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"]')).toHaveAttribute('data-dirty', 'true');

  await page.locator('[data-part="nav-link"][href="#/settings"]').click();
  await dialog.locator('[data-part="dialog-confirm"]').click();
  await expect(page).toHaveURL(/#\/settings$/);
  expect(readFileSync(file, 'utf8')).toBe('on disk');

  // without unsaved text the route change is not guarded
  await page.goto(session);
  await expect(ta).toHaveValue('on disk');
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"]')).toHaveAttribute('data-dirty', 'false');
  await page.locator('[data-part="nav-link"][href="#/settings"]').click();
  await expect(page).toHaveURL(/#\/settings$/);
});

test('editor: the open files, the one on show and unsaved text survive a reload of the page', async ({ page }) => {
  const a = join(e2eInfo().work, 'editor-keep-a.txt');
  const b = join(e2eInfo().work, 'editor-keep-b.txt');
  writeFileSync(a, 'a on disk');
  writeFileSync(b, 'b on disk');
  await startSession(page, 'see `editor-keep-a.txt` and `editor-keep-b.txt`');
  for (const name of ['editor-keep-a.txt', 'editor-keep-b.txt']) {
    const link = page.locator(`[data-part="message-assistant"] code[data-file="${name}"]`);
    await expect(link).toBeVisible({ timeout: 10_000 });
    await link.click();
  }
  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  const tabs = pane.locator('[data-part="side-tab"][data-kind="file"]');
  await expect(ta).toHaveValue('b on disk');
  await pane.locator('[data-part="side-tab-select"]').first().click();
  await expect(ta).toHaveValue('a on disk');
  await ta.focus();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(', and more');

  // no beforeunload prompt: the draft is kept instead
  let asked = 0;
  page.on('dialog', (d) => {
    asked += 1;
    d.accept().catch(() => {});
  });
  await page.reload();
  await expect(tabs).toHaveText(['editor-keep-a.txt *', 'editor-keep-b.txt']);
  await expect(tabs.first()).toHaveAttribute('data-active', 'true');
  await expect(tabs.first()).toHaveAttribute('data-dirty', 'true');
  await expect(ta).toHaveValue('a on disk, and more');
  await expect(pane.locator('[data-part="editor-conflict"]')).toBeHidden();
  expect(asked).toBe(0);
  expect(readFileSync(a, 'utf8')).toBe('a on disk');

  await pane.locator('[data-part="side-tab-select"]').nth(1).click();
  await expect(ta).toHaveValue('b on disk');
  await page.reload();
  await expect(tabs.nth(1)).toHaveAttribute('data-active', 'true');
  await expect(tabs.first()).toHaveAttribute('data-dirty', 'true');

  // a draft whose file changed on disk must not overwrite it silently
  writeFileSync(a, 'a by someone else');
  touchLater(a);
  await page.reload();
  await pane.locator('[data-part="side-tab-select"]').first().click();
  await expect(ta).toHaveValue('a on disk, and more');
  await expect(pane.locator('[data-part="editor-conflict"]')).toBeVisible();
  await pane.locator('[data-part="editor-save"]').click();
  expect(readFileSync(a, 'utf8')).toBe('a by someone else');
  await pane.locator('[data-part="editor-overwrite"]').click();
  await expect(tabs.first()).toHaveAttribute('data-dirty', 'false');
  expect(readFileSync(a, 'utf8')).toBe('a on disk, and more');

  await pane.locator('[data-part="side-tab-close"]').nth(1).click();
  await expect(tabs).toHaveCount(1);
  await page.reload();
  await expect(tabs).toHaveText(['editor-keep-a.txt']);
  await expect(tabs.first()).toHaveAttribute('data-dirty', 'false');
  await expect(ta).toHaveValue('a on disk, and more');

  // a draft discarded with its tab does not come back
  await ta.fill('given up');
  // the daemon names the file by its real path, which need not be the one this test wrote to
  const drafts = () =>
    page.evaluate(() =>
      Object.entries(localStorage)
        .filter(([key]) => key.startsWith('ez.draft.') && key.endsWith('/editor-keep-a.txt'))
        .map(([, value]) => String(value)),
    );
  await expect.poll(drafts).toEqual([expect.stringContaining('given up')]);
  await pane.locator('[data-part="side-tab-close"]').click();
  await page.locator('[data-part="session-dialog"] [data-part="dialog-confirm"]').click();
  await expect(pane).toHaveCount(0);
  expect(await drafts()).toEqual([]);
  await page.locator('[data-part="message-assistant"] code[data-file="editor-keep-a.txt"]').click();
  await expect(ta).toHaveValue('a on disk, and more');
});

test('editor: when the turn of the agent ends, an open file shows what is on disk now; unsaved text is never replaced', async ({
  page,
}) => {
  const clean = join(e2eInfo().work, 'editor-turn-clean.txt');
  const dirty = join(e2eInfo().work, 'editor-turn-dirty.txt');
  writeFileSync(clean, 'before the turn');
  writeFileSync(dirty, 'before the turn');
  await startSession(page, 'see `editor-turn-clean.txt` and `editor-turn-dirty.txt`');
  for (const name of ['editor-turn-dirty.txt', 'editor-turn-clean.txt']) {
    const link = page.locator(`[data-part="message-assistant"] code[data-file="${name}"]`);
    await expect(link).toBeVisible({ timeout: 10_000 });
    await link.click();
  }
  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  const select = pane.locator('[data-part="side-tab-select"]');
  await select.first().click();
  await expect(ta).toHaveValue('before the turn');
  await ta.fill('mine');
  await select.nth(1).click();
  await expect(ta).toHaveValue('before the turn');

  // stands in for the agent writing the file during its turn
  for (const file of [clean, dirty]) {
    writeFileSync(file, 'written during the turn');
    touchLater(file);
  }
  await page.locator('[data-part="composer-input"]').fill('go on');
  await page.locator('[data-part="composer-send"]').click();
  await expect(ta).toHaveValue('written during the turn', { timeout: 15_000 });
  await expect(pane.locator('[data-part="editor-conflict"]')).toBeHidden();

  await select.first().click();
  await expect(ta).toHaveValue('mine');
  await expect(pane.locator('[data-part="editor-conflict"]')).toBeVisible();
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"]').first()).toHaveAttribute('data-dirty', 'true');
  expect(readFileSync(dirty, 'utf8')).toBe('written during the turn');
});

/** Types at the end of the file on show and returns how long each key took to land, in ms. */
async function typeAtEnd(page: Page, text: string) {
  const ta = page.locator('[data-part="side-pane"] [data-part="editor-textarea"]');
  await ta.focus();
  await ta.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  const started = Date.now();
  await page.keyboard.type(text);
  // wait for a frame after the last key
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
  return (Date.now() - started) / text.length;
}

test('editor: a large file gets its colours back when typing pauses, stays quick to type in, and saves', async ({ page }) => {
  const file = join(e2eInfo().work, 'editor-lazy.js');
  // above the 20 000 character limit for highlighting on every key
  const text = Array.from({ length: 1200 }, (_, i) => `const value${i} = ${i}; // line ${i + 1}\n`).join('');
  expect(text.length).toBeGreaterThan(20_000);
  expect(text.length).toBeLessThan(400_000);
  writeFileSync(file, text);
  await openFromChat(page, 'editor-lazy.js');
  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  const editor = pane.locator('[data-part="code-editor"]');
  await expect(ta).toHaveValue(text);
  await expect(editor).toHaveAttribute('data-mode', 'rich');
  await expect(editor).toHaveAttribute('data-paint', 'code');
  await expect(pane.locator('[data-part="editor-gutter"]')).toHaveText(/\n1201$/);

  const typed = 'let typedHere = 12345;';
  const perKey = await typeAtEnd(page, typed);
  expect(perKey).toBeLessThan(100);
  await expect(ta).toHaveValue(text + typed);
  await expect(editor).toHaveAttribute('data-paint', 'code');
  await expect(pane.locator('[data-part="editor-highlight"]')).toContainText(typed);
  expect(await editor.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 40)).toBe(true);

  await page.keyboard.press('ControlOrMeta+s');
  await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'false');
  expect(readFileSync(file, 'utf8')).toBe(text + typed);
});

for (const [what, name, make] of [
  ['more than 400 000 characters', 'editor-plain-chars.js', () => `const filler = '${'x'.repeat(98)}';\n`.repeat(4200)],
  ['more than 10 000 lines', 'editor-plain-lines.js', () => 'let a;\n'.repeat(12_000)],
] as const) {
  test(`editor: a file of ${what} is edited in a plain text box, stays quick to type in, and saves`, async ({ page }) => {
    const file = join(e2eInfo().work, name);
    const text = make();
    writeFileSync(file, text);
    await openFromChat(page, name);
    const pane = page.locator('[data-part="side-pane"]');
    const ta = pane.locator('[data-part="editor-textarea"]');
    const editor = pane.locator('[data-part="code-editor"]');
    await expect(editor).toHaveAttribute('data-mode', 'plain');
    expect(await ta.evaluate((el: HTMLTextAreaElement) => el.value.length)).toBe(text.length);
    await expect(pane.locator('[data-part="editor-notice"]')).toBeVisible();
    await expect(pane.locator('[data-part="editor-gutter"]')).toBeEmpty();
    await expect(pane.locator('[data-part="editor-highlight"]')).toBeEmpty();

    const typed = '// typed at the end';
    const perKey = await typeAtEnd(page, typed);
    expect(perKey).toBeLessThan(100);
    expect(await ta.evaluate((el: HTMLTextAreaElement) => el.value.slice(-40))).toBe((text + typed).slice(-40));
    await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'true');
    expect(await ta.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 40)).toBe(true);

    await page.keyboard.press('ControlOrMeta+s');
    await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'false');
    expect(readFileSync(file, 'utf8')).toBe(text + typed);
  });
}

test('editor keyboard: Tab and Enter edits can be undone and redone; Escape, then Tab, leaves the text box', async ({ page }) => {
  const text = 'function a() {\n  return 1;\n}\n';
  writeFileSync(join(e2eInfo().work, 'editor-keys.js'), text);
  await openFromChat(page, 'editor-keys.js');
  const pane = page.locator('[data-part="side-pane"]');
  const ta = pane.locator('[data-part="editor-textarea"]');
  await expect(ta).toHaveValue(text);
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('data-part'));

  // the edits must land in the text box's native undo history
  await ta.focus();
  await ta.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(14, 14)); // after "function a() {"
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('x');
  const edited = 'function a() {\n  x\n  return 1;\n}\n';
  await expect(ta).toHaveValue(edited);
  for (let i = 0; i < 6 && (await ta.inputValue()) !== text; i++) await page.keyboard.press('ControlOrMeta+z');
  await expect(ta).toHaveValue(text);
  await expect(pane.locator('[data-part="editor-dirty"]')).toHaveAttribute('data-on', 'false');
  await expect(pane.locator('[data-part="editor-highlight"]')).toHaveText(`${text}\n`, { useInnerText: false });
  for (let i = 0; i < 6 && (await ta.inputValue()) !== edited; i++) await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(ta).toHaveValue(edited);
  await ta.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, el.value.length));
  await page.keyboard.press('Tab');
  await expect(ta).toHaveValue('  function a() {\n    x\n    return 1;\n  }\n');
  await page.keyboard.press('Shift+Tab');
  await expect(ta).toHaveValue(edited);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(ta).toHaveValue('  function a() {\n    x\n    return 1;\n  }\n');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(ta).toHaveValue(edited);

  // Tab indents, so Escape then Tab is the keyboard's way out
  await page.keyboard.press('Escape');
  await expect(pane).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  expect(await focused()).toBe('editor-save');
  await expect(ta).toHaveValue(edited);
  await page.keyboard.press('Tab');
  expect(await focused()).toBe('editor-textarea');
  // Escape followed by typing does not arm the way out
  await ta.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
  await page.keyboard.press('Escape');
  await page.keyboard.type('a');
  await page.keyboard.press('Tab');
  expect(await focused()).toBe('editor-textarea');
  await expect(ta).toHaveValue(`a  ${edited}`);
  await expect(ta).toHaveAttribute('aria-description', /Escape/);
});

test('editor: a link to another file in rendered markdown opens that file in a tab and stays in the session', async ({ page }) => {
  const { work } = e2eInfo();
  mkdirSync(join(work, 'linked-e2e'), { recursive: true });
  writeFileSync(join(work, 'linked-e2e', 'index.md'), '# Index\n\n[the other](./other.md) and `deep/code.js` and [gone](./gone.md)\n');
  writeFileSync(join(work, 'linked-e2e', 'other.md'), 'other text\n');
  mkdirSync(join(work, 'linked-e2e', 'deep'), { recursive: true });
  writeFileSync(join(work, 'linked-e2e', 'deep', 'code.js'), 'const deep = 1;\n');
  await openFromChat(page, 'linked-e2e/index.md');
  const session = page.url();
  const pane = page.locator('[data-part="side-pane"]');
  await pane.locator('[data-part="editor-view"]').click();
  const rendered = pane.locator('[data-part="editor-rendered"]');

  await rendered.locator('a', { hasText: 'the other' }).click();
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"][data-active="true"]')).toHaveText('other.md');
  await expect(pane.locator('[data-part="editor-textarea"]')).toHaveValue('other text\n');
  expect(page.url()).toBe(session);

  await pane.locator('[data-part="side-tab-select"]', { hasText: 'index.md' }).click();
  await rendered.locator('code[data-file]').focus();
  await page.keyboard.press('Enter');
  await expect(pane.locator('[data-part="side-tab"][data-kind="file"][data-active="true"]')).toHaveText('code.js');
  expect(page.url()).toBe(session);

  // a link to a file that is not there says so and goes nowhere
  await pane.locator('[data-part="side-tab-select"]', { hasText: 'index.md' }).click();
  await rendered.locator('a', { hasText: 'gone' }).click();
  await expect(pane.locator('[data-part="editor-saved"]')).not.toBeEmpty();
  expect(page.url()).toBe(session);
});

test('a file outside the folders ezAI may open says so instead of claiming it does not exist', async ({ page }) => {
  // the run's folder holds the work folder, the only root, so a file next to it is outside every root
  const outside = join(E2E_DIR, 'outside-e2e.txt');
  writeFileSync(outside, 'x\n');
  await openFromChat(page, outside);
  await expect(page.getByText(`${outside} is outside the folders ezAI may open`)).toBeVisible();
  await expect(page.getByText(`${outside} does not exist`)).toHaveCount(0);
});
