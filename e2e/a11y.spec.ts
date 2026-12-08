import { expect, test } from '@playwright/test';
import { e2eInfo, login, startSession } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('the close button of a sheet asks before it throws typed text away', async ({ page }) => {
  await page.goto('/#/routines');
  await page.locator('[data-part="routine-new"]').click();
  await page.locator('[data-part="routine-name-input"]').fill('typed and not saved');
  await page.locator('[data-part="sheet-close"]').click();
  const question = page.locator('[data-part="session-dialog"]');
  await expect(question).toBeVisible();
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('[data-part="routine-name-input"]')).toHaveValue('typed and not saved');

  await page.locator('[data-part="sheet-close"]').click();
  await question.getByRole('button', { name: 'Discard' }).click();
  await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);

  // an untouched form closes without a question
  await page.locator('[data-part="routine-new"]').click();
  await page.locator('[data-part="sheet-close"]').click();
  await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);
  await expect(question).toHaveCount(0);
});

test('a choice menu is a listbox of options, and the actions under it are plain buttons outside the list', async ({ page }) => {
  await startSession(page, 'hello');
  const chip = page.locator('[data-role="account-chip"]');
  await expect(chip).toHaveAttribute('aria-haspopup', 'listbox');
  await chip.click();
  const menu = page.locator('[data-part="choice-menu"]');
  const list = menu.getByRole('listbox');
  await expect(list).toHaveCount(1);
  await expect(menu).not.toHaveAttribute('role', /.*/);
  // every child of the listbox is an option, and no option lives outside it
  expect(await list.locator('> *').count()).toBe(await list.locator('> [role="option"]').count());
  await expect(menu.locator('[role="option"]')).toHaveCount(await list.locator('> [role="option"]').count());
  await expect(list.locator('[role="option"][aria-selected="true"]')).toHaveCount(1);
  const action = menu.locator('[data-part="choice-row"][data-kind="action"]');
  await expect(action).toHaveCount(1);
  await expect(action).not.toHaveAttribute('role', /.*/);
  await expect(list.locator('hr')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(chip).toBeFocused();

  await expect(page.locator('[data-part="mode-pill"]')).toHaveAttribute('aria-haspopup', 'listbox');
  await expect(page.locator('[data-part="effort-pill"]')).toHaveAttribute('aria-haspopup', 'listbox');
  await expect(page.locator('[data-part="model-pill"]')).toHaveAttribute('aria-haspopup', 'menu');
  await page.locator('[data-part="mode-pill"]').click();
  await expect(page.getByRole('listbox')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.locator('[data-part="model-pill"]').click();
  await expect(page.locator('[data-part="model-picker"]')).toHaveRole('menu');
});

test('both menus answer to the same keys: Home, End, and Tab closes and moves on from the button', async ({ page }) => {
  await startSession(page, 'hello');
  for (const [opener, popup, rows] of [
    ['[data-part="session-actions"]', '[data-part="session-menu"]', '[role="menuitem"]:not(:disabled)'],
    ['[data-part="mode-pill"]', '[data-part="choice-menu"]', '[data-part="choice-row"]:not(:disabled)'],
  ] as const) {
    const button = page.locator(opener);
    await button.click();
    const items = page.locator(`${popup} ${rows}`);
    await expect(items.first()).toBeVisible();
    await page.keyboard.press('End');
    await expect(items.last()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('End');
    await page.keyboard.press('Home');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator(popup)).toHaveCount(0);
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    // Tab went on from the button, not from the top of the page
    const where = await page.evaluate((sel) => {
      const from = document.querySelector(sel);
      const at = document.activeElement;
      return !!from && !!at && at !== document.body && !!(from.compareDocumentPosition(at) & Node.DOCUMENT_POSITION_FOLLOWING);
    }, opener);
    expect(where).toBe(true);
  }
});

test('the pick dialog offers its options as buttons in a named group', async ({ page }) => {
  await page.goto('/#/new');
  const roles = await page.evaluate(async () => {
    const { pickDialog } = await import('/core/dialogs.js' as string);
    void pickDialog({
      title: 'Which one',
      options: [
        { id: 'personal', label: 'Personal' },
        { id: 'work', label: 'Work' },
      ],
    });
    const group = document.querySelector('[data-part="session-pick"]');
    return {
      group: group?.getAttribute('role'),
      name: group?.getAttribute('aria-label'),
      rows: [...(group?.children ?? [])].map((el) => `${el.tagName}:${el.getAttribute('role')}`),
    };
  });
  expect(roles).toEqual({ group: 'group', name: 'Which one', rows: ['BUTTON:null', 'BUTTON:null'] });
  const work = page.locator('[data-part="session-pick"]').getByRole('button', { name: 'Work' });
  await expect(work).toBeVisible();
  await work.click();
  await expect(page.locator('[data-part="session-dialog"]')).toHaveCount(0);
});

test('the divider of the side pane says how wide the pane is, and the keys move it', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  await startSession(page, 'hello');
  await page.locator('[data-part="browser-toggle"]').click();
  const divider = page.locator('[data-part="pane-resizer"]');
  await expect(divider).toHaveRole('separator');
  await expect(divider).toHaveAttribute('aria-controls', (await page.locator('[data-part="side-pane"]').getAttribute('id')) ?? 'no id');
  const now = async () => Number(await divider.getAttribute('aria-valuenow'));
  // the value is the width of the pane's column: the pane and the 8px gap before it
  const width = async () => Math.round(((await page.locator('[data-part="side-pane"]').boundingBox())?.width ?? 0) + 8);
  const min = Number(await divider.getAttribute('aria-valuemin'));
  const max = Number(await divider.getAttribute('aria-valuemax'));
  expect(min).toBe(320);
  expect(max).toBeGreaterThan(min);
  expect(await now()).toBe(await width());

  const before = await now();
  await divider.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(now).toBe(before - 32);
  expect(await width()).toBe(before - 32);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(now).toBe(before);
  expect(await width()).toBe(before);
  await page.keyboard.press('Home');
  await expect.poll(now).toBe(min);
  await page.keyboard.press('End');
  await expect.poll(now).toBe(max);
  expect(await width()).toBe(max);

  // a smaller window leaves less room, and the divider says so
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect.poll(async () => Number(await divider.getAttribute('aria-valuemax'))).toBeLessThan(max);
});

test('the open file in the Files list is marked on its button, and the list holds no options', async ({ page }) => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = join(e2eInfo().work, 'a11y-files');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'one.txt'), 'one\n');
  writeFileSync(join(dir, 'two.txt'), 'two\n');
  await page.goto('/#/files');
  await page.locator('[data-part="file-row"][data-name="a11y-files"] [data-part="file-open"]').click();
  await page.locator('[data-part="file-row"][data-name="one.txt"] [data-part="file-open"]').click();
  const list = page.locator('[data-part="file-list"]');
  await expect(list.locator('[role="option"]')).toHaveCount(0);
  await expect(list).not.toHaveAttribute('role', /.*/);
  await expect(list.locator('[aria-current="true"]')).toHaveCount(1);
  await expect(page.locator('[data-part="file-row"][data-name="one.txt"] [data-part="file-open"]')).toHaveAttribute('aria-current', 'true');
  await page.locator('[data-part="file-row"][data-name="two.txt"] [data-part="file-open"]').click();
  await expect(page.locator('[data-part="file-row"][data-name="two.txt"] [data-part="file-open"]')).toHaveAttribute('aria-current', 'true');
  await expect(list.locator('[aria-current="true"]')).toHaveCount(1);
});

test('Chat or Code is a named group of toggle buttons that the keyboard reaches, described by its note', async ({ page }) => {
  await page.goto('/#/new');
  const group = page.getByRole('group', { name: 'Session type' });
  await expect(group).toBeVisible();
  const chat = group.getByRole('button', { name: 'Chat' });
  const code = group.getByRole('button', { name: 'Code' });
  await expect(code).toHaveAttribute('aria-pressed', 'true');
  await expect(chat).toHaveAttribute('aria-pressed', 'false');
  const describedBy = await group.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  await expect(page.locator(`#${describedBy}`)).toHaveAttribute('data-part', 'ns-kind-note');
  await chat.focus();
  await page.keyboard.press('Enter');
  await expect(chat).toHaveAttribute('aria-pressed', 'true');
  await expect(code).toHaveAttribute('aria-pressed', 'false');
  await code.focus();
  await page.keyboard.press('Space');
  await expect(code).toHaveAttribute('aria-pressed', 'true');
});
