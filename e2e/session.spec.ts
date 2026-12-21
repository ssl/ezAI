import { expect, type Page, test } from '@playwright/test';
import {
  allAnswered,
  boxOf,
  choose,
  dropSocket,
  e2eInfo,
  holdRequests,
  hookSockets,
  login,
  releaseRequests,
  setFolder,
  startSession,
} from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

/** Every request the page sent has its answer, and what the answers set off has been drawn. */
async function settled(page: Page) {
  await allAnswered(page);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

test('session: context meter, effort and browser setting keep their value (browser always available)', async ({ page }) => {
  await startSession(page, 'pills');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: pills');
  await expect(page.locator('[data-part="context-meter"]')).toBeVisible();
  await expect(page.locator('[data-part="context-text"]')).toHaveText('1%');
  await expect(page.locator('[data-part="profile-free"]')).toHaveText(/^90%/);

  await page.locator('[data-part="effort-pill"]').click();
  await page.locator('[data-part="choice-menu"] [data-part="choice-row"][data-value="high"]').click();
  await expect(page.locator('[data-part="effort-pill"]')).toHaveAttribute('data-effort', 'high');
  await expect(page.locator('[data-part="browser-pill"]')).toHaveCount(0);
  await expect(page.locator('[data-part="browser-toggle"]')).toBeVisible();

  await page.reload();
  await expect(page.locator('[data-part="effort-pill"]')).toHaveAttribute('data-effort', 'high');
  await expect(page.locator('[data-part="browser-toggle"]')).toBeVisible();

  await page.locator('[data-part="model-pill"]').click();
  await expect(page.locator('[data-part="model-picker"] [data-family="opus"]')).toBeVisible();
});

test('new session looks like an empty chat; no terminal option; working row while a turn runs', async ({ page }) => {
  await page.goto('/#/new');
  await expect(page.locator('[data-part="ns-screen"], [data-part="ns-compare"]')).toHaveCount(0);
  await expect(page.locator('[data-part="composer-box"] [data-part="ns-prompt"]')).toBeVisible();
  await expect(page.locator('[data-part="ns-submit"]')).toBeDisabled();
  await page.locator('[data-part="ns-prompt"]').fill('x');
  await expect(page.locator('[data-part="ns-submit"]')).toBeEnabled();
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill('slowly [slow]');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page.locator('[data-part="working"]')).toBeVisible();
  await expect(page.locator('[data-part="working"]')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('[data-part="tasks-bar"]')).not.toContainText('null');
});

test('side browser on the web: no mirror, a clear note to use the desktop app', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill('web browser');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.locator('[data-part="browser-toggle"]')).toBeVisible();
  await page.locator('[data-part="session-actions"]').click();
  await expect(page.locator('[data-part="session-menu"] button', { hasText: /browser/i })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-part="browser-pane"]')).toHaveCount(0);
  await page.locator('[data-part="browser-toggle"]').click();
  const pane = page.locator('[data-part="browser-pane"][data-mode="web"]');
  await expect(pane.locator('[data-part="browser-web-note"]')).toContainText('npm run desktop');
  await pane.locator('[data-part="browser-close"]').click();
  await expect(pane).toHaveCount(0);
});

test('archive a chat: leaves the list, lives under Archive, restores', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill('archive me');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  const item = page.locator('[data-part="session-item"][data-active="true"]');
  await expect(item).toHaveCount(1);
  await page.locator('[data-part="session-actions"]').click();
  await page.locator('[data-part="session-menu"] button', { hasText: /archiv/i }).click();
  await expect(page.locator('[data-part="session-item"][data-active="true"]')).toHaveCount(0);
  await page.locator('[data-part="archive-toggle"]').click();
  await expect(page.locator('[data-archive="true"] [data-part="session-item"][data-active="true"]')).toHaveCount(1);
  await page.locator('[data-part="session-actions"]').click();
  await page.locator('[data-part="session-menu"] button', { hasText: /restore/i }).click();
  await expect(page.locator('[data-archive="true"]')).toHaveCount(0);
  await expect(page.locator('[data-part="session-item"][data-active="true"]')).toHaveCount(1);
});

test('the line between chat and browser can be dragged, is remembered and resets on double-click', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill('hello');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await page.locator('[data-part="browser-toggle"]').click();
  const pane = page.locator('[data-part="browser-pane"]');
  const grip = page.locator('[data-part="pane-resizer"]');
  await expect(grip).toBeVisible();
  const before = (await boxOf(pane)).width;
  const g = await boxOf(grip);
  await page.mouse.move(g.x + 4, g.y + 200);
  await page.mouse.down();
  await page.mouse.move(g.x - 196, g.y + 200, { steps: 6 });
  await page.mouse.up();
  const after = (await boxOf(pane)).width;
  expect(after).toBeGreaterThan(before + 150);
  await page.reload();
  // in a browser the pane only reopens by itself when it has open files
  await expect(pane).toHaveCount(0);
  await page.locator('[data-part="browser-toggle"]').click();
  await expect(pane).toBeVisible();
  expect((await boxOf(pane)).width).toBeGreaterThan(before + 150);
  await grip.dblclick();
  expect(Math.abs((await boxOf(pane)).width - before)).toBeLessThan(4);
  await grip.focus();
  await page.keyboard.press('ArrowLeft');
  expect((await boxOf(pane)).width).toBeGreaterThan(before + 20);
});

test('the rail, tabs and composer lie on the page without a backdrop pass and stay one flat colour after hovers and a pane drag', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 800 });
  await startSession(page, 'glass');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: glass');
  await page.locator('[data-part="browser-toggle"]').click();
  await expect(page.locator('[data-part="pane-resizer"]')).toBeVisible();
  for (const link of await page.locator('[data-part="nav-link"]').all()) await link.hover();
  await page.locator('[data-part="message"]').last().hover();
  const g = await boxOf(page.locator('[data-part="pane-resizer"]'));
  await page.mouse.move(g.x + 4, g.y + 200);
  await page.mouse.down();
  await page.mouse.move(g.x - 120, g.y + 200, { steps: 6 });
  await page.mouse.up();
  await page.mouse.move(700, 300);

  // a backdrop-filter over the flat page adds nothing to see, and Chromium can draw part of it from a stale frame
  const filters = await page.evaluate(() =>
    ['sidebar', 'tabs', 'topbar-end', 'composer-box'].map((part) => {
      const el = document.querySelector(`[data-part="${part}"]`);
      return `${part}: ${el ? getComputedStyle(el).backdropFilter : 'missing'}`;
    }),
  );
  expect(filters).toEqual(['sidebar: none', 'tabs: none', 'topbar-end: none', 'composer-box: none']);

  // the empty right part of the composer, between its last pill and the buttons at its end
  const box = await boxOf(page.locator('[data-part="composer-box"]'));
  const { left, end } = await page.evaluate((right) => {
    const rects = [...document.querySelectorAll('[data-part="composer-row"] > *')]
      .map((e) => e.getBoundingClientRect())
      .filter((r) => r.width);
    const left = Math.max(...rects.filter((r) => r.right < right - 100).map((r) => r.right));
    return { left, end: Math.min(...rects.filter((r) => r.left > left).map((r) => r.left)) };
  }, box.x + box.width);
  const clip = { x: left + 12, y: box.y + 8, width: end - 12 - left - 12, height: box.height - 16 };
  expect(clip.width).toBeGreaterThan(40);
  const png = (await page.screenshot({ clip })).toString('base64');
  const spread = await page.evaluate(async (data) => {
    // the page's CSP does not allow data: URLs to be fetched
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.drawImage(bitmap, 0, 0);
    const { data: px, width, height } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    const cols: number[] = [];
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let y = 0; y < height; y++)
        sum += (px[(y * width + x) * 4] ?? 0) + (px[(y * width + x) * 4 + 1] ?? 0) + (px[(y * width + x) * 4 + 2] ?? 0);
      cols.push(sum / height / 3);
    }
    return Math.max(...cols) - Math.min(...cols);
  }, png);
  expect(spread).toBeLessThan(2);
});

test('bypass: a new chat starts and the mode switches without any confirm dialog', async ({ page }) => {
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs += 1;
    d.dismiss();
  });
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await choose(page, 'ns-mode', 'bypass');
  await page.locator('[data-part="ns-prompt"]').fill('without asking');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await page.locator('[data-part="mode-pill"]').click();
  await page
    .locator('[data-part="choice-menu"] [role="menuitemradio"], [data-part="choice-menu"] button', { hasText: /plan/i })
    .first()
    .click();
  await page.locator('[data-part="mode-pill"]').click();
  await page
    .locator('[data-part="choice-menu"] [role="menuitemradio"], [data-part="choice-menu"] button', { hasText: /bypass/i })
    .first()
    .click();
  await expect(page.locator('[data-part="mode-pill"]')).toHaveAttribute('data-mode', 'bypass');
  await expect(page.locator('[data-part="dialog"], dialog[open]')).toHaveCount(0);
  expect(dialogs).toBe(0);
});

test('a new session starts with the model, mode and effort of the last one, also when changed inside a session', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-model"]').click();
  await page.locator('[data-part="model-picker"] [data-family="opus"]').hover();
  await page.locator('[data-part="model-sub"] [data-model="claude-opus-4-8"]').click();
  await choose(page, 'ns-mode', 'plan');
  await choose(page, 'ns-effort', 'high');
  await page.locator('[data-part="ns-prompt"]').fill('remember my choices');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);

  await page.goto('/#/new');
  await expect(page.locator('[data-part="ns-model"]')).toHaveAttribute('data-value', 'claude-opus-4-8');
  await expect(page.locator('[data-part="ns-mode"]')).toHaveAttribute('data-value', 'plan');
  await expect(page.locator('[data-part="ns-effort"]')).toHaveAttribute('data-value', 'high');
  await expect(page.locator('[data-part="model-picker"] [data-model="default"]')).toHaveCount(0);

  await page.goBack();
  await expect(page.locator('[data-part="effort-pill"]')).toBeVisible();
  await page.locator('[data-part="effort-pill"]').click();
  await page.locator('[data-part="choice-menu"] [data-part="choice-row"][data-value="low"]').click();
  await expect(page.locator('[data-part="effort-pill"]')).toHaveAttribute('data-effort', 'low');
  await page.goto('/#/new');
  await expect(page.locator('[data-part="ns-effort"]')).toHaveAttribute('data-value', 'low');
  await expect(page.locator('[data-part="ns-mode"]')).toHaveAttribute('data-value', 'plan');
});

test('when Claude Code switches the model itself, the pill follows, a note and a toast say so, and switching back works', async ({
  page,
}) => {
  await startSession(page, 'first');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: first');
  await page.locator('[data-part="model-pill"]').click();
  await page.locator('[data-part="model-picker"] [data-family="opus"]').hover();
  await page.locator('[data-part="model-sub"] [data-model="claude-opus-5-5"]').click();
  await expect(page.locator('[data-part="model-pill"]')).toContainText('Opus 5.5');

  await page.locator('[data-part="composer-input"]').fill('refuse this [refusal]');
  await page.locator('[data-part="composer-input"]').press('Enter');
  await expect(page.locator('[data-part="model-pill"]')).toContainText('Opus 4.8');
  await expect(page.locator('[data-part="session-note"]', { hasText: 'Opus 5.5 → Opus 4.8' })).toBeVisible();
  await expect(page.locator('[data-part="toast"]', { hasText: 'Opus 4.8' })).toBeVisible();

  await page.locator('[data-part="model-pill"]').click();
  await page.locator('[data-part="model-picker"] [data-family="opus"]').hover();
  await page.locator('[data-part="model-sub"] [data-model="claude-opus-5-5"]').click();
  await expect(page.locator('[data-part="model-pill"]')).toContainText('Opus 5.5');
  await page.reload();
  await expect(page.locator('[data-part="model-pill"]')).toContainText('Opus 5.5');
});

/** A session on Opus 5.5 in which Claude Code switched to Opus 4.8 at the second message. */
async function switched(page: Page) {
  await startSession(page, 'first');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: first');
  await page.locator('[data-part="model-pill"]').click();
  await page.locator('[data-part="model-picker"] [data-family="opus"]').hover();
  await page.locator('[data-part="model-sub"] [data-model="claude-opus-5-5"]').click();
  await expect(page.locator('[data-part="model-pill"]')).toContainText('Opus 5.5');
  await page.locator('[data-part="composer-input"]').fill('refuse this [refusal]');
  await page.locator('[data-part="composer-input"]').press('Enter');
  await expect(page.locator('[data-part="model-pill"]')).toContainText('Opus 4.8');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('fallback model');
}

test('the note of a model switch takes its message back: transcript shorter, text in the composer, model restored', async ({ page }) => {
  await switched(page);
  const input = page.locator('[data-part="composer-input"]');
  await input.fill('typed meanwhile');
  await page.locator('[data-part="session-note"] [data-part="note-undo"]').click();
  await expect(input).toHaveValue('refuse this [refusal]\ntyped meanwhile');
  await expect(page.locator('[data-part="session-note"]', { hasText: 'Opus 4.8' })).toHaveCount(0);
  await expect(page.locator('[data-part="message-user"]')).toHaveText(['first']);
  await expect(page.locator('[data-part="message-assistant"]')).toHaveCount(1);
  await expect(page.locator('[data-part="model-pill"]')).toContainText('Opus 5.5');
  await expect(page.locator('[data-part="toast"]', { hasText: 'Opus 4.8' })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('[data-part="message-user"]')).toHaveText(['first']);
});

test('the toast of a model switch takes its message back from another page too', async ({ page }) => {
  await switched(page);
  const url = page.url();
  await page.goto('/#/new');
  await page.locator('[data-part="toast"] [data-part="toast-undo"]').click();
  await expect(page).toHaveURL(url);
  await expect(page.locator('[data-part="composer-input"]')).toHaveValue('refuse this [refusal]');
  await expect(page.locator('[data-part="message-user"]')).toHaveText(['first']);
  await expect(page.locator('[data-part="model-pill"]')).toContainText('Opus 5.5');
});

test('rewinding to an earlier message asks first when more turns go, and can leave the files', async ({ page }) => {
  await startSession(page, 'one');
  const input = page.locator('[data-part="composer-input"]');
  for (const text of ['two', 'three']) {
    await expect(page.locator('[data-part="working"]')).toHaveCount(0);
    await input.fill(text);
    await input.press('Enter');
    await expect(page.locator('[data-part="message-assistant"]').last()).toContainText(`Echo: ${text}`);
  }
  await expect(page.locator('[data-part="working"]')).toHaveCount(0);
  const second = page.locator('[data-part="message"][data-role="user"]', { hasText: 'two' });
  await second.hover();
  await second.locator('[data-part="rewind"]').click();
  await expect(page.locator('[data-part="session-menu"] button')).toHaveText([
    'Undo to here',
    'Rewind files to here',
    'Conversation and files to here',
  ]);
  await page.locator('[data-part="session-menu"] button', { hasText: 'Undo to here' }).click();
  await expect(page.locator('dialog[open]')).toContainText('2');
  await page.locator('dialog[open] [data-part="dialog-confirm"]').click();
  await expect(input).toHaveValue('two');
  await expect(page.locator('[data-part="message-user"]')).toHaveText(['one']);

  // the last message goes without a question
  await input.fill('');
  const last = page.locator('[data-part="message"][data-role="user"]', { hasText: 'one' });
  await last.hover();
  await last.locator('[data-part="rewind"]').click();
  await page.locator('[data-part="session-menu"] button', { hasText: 'Undo to here' }).click();
  await expect(input).toHaveValue('one');
  await expect(page.locator('[data-part="message-user"]')).toHaveCount(0);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('stopping a turn puts the waiting message in front of what is being typed', async ({ page }) => {
  await startSession(page, 'first');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: first');
  const input = page.locator('[data-part="composer-input"]');
  await input.fill('take your time [long]');
  await input.press('Enter');
  await input.fill('waiting one');
  await input.press('Enter');
  await expect(page.locator('[data-part="queue-item"]')).toHaveCount(1);
  await input.fill('half typed');
  await page.locator('[data-part="session-actions"]').click();
  await page.locator('[data-part="session-menu"] button', { hasText: 'Interrupt' }).click();
  await expect(input).toHaveValue('waiting one\nhalf typed');
  await expect(page.locator('[data-part="queue-item"]')).toHaveCount(0);
});

test('a message that could not be sent comes back in front of what was typed meanwhile', async ({ page }) => {
  await hookSockets(page);
  await startSession(page, 'first');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: first');
  const input = page.locator('[data-part="composer-input"]');
  await holdRequests(page, '"sessions.send"');
  await input.fill('never arrives');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await input.fill('typed meanwhile');
  await holdRequests(page, '');
  await dropSocket(page);
  await expect(input).toHaveValue('never arrives\ntyped meanwhile');
  await expect(page.locator('[data-part="message"][data-pending="true"]')).toHaveCount(0);
});

test('a reconnect leaves the reader where they were, and the focus where it was', async ({ page }) => {
  await hookSockets(page);
  await startSession(page, Array.from({ length: 150 }, (_, i) => `line ${i}`).join('\n\n'));
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('line 149');
  const messages = page.locator('[data-part="messages"]');
  const top = () => messages.evaluate((el) => el.scrollTop);
  await expect.poll(top).toBeGreaterThan(500);

  await messages.hover();
  // the last of the reply may still be landing, which keeps the view at the bottom
  await expect(async () => {
    await page.mouse.wheel(0, -100_000);
    expect(await top()).toBe(0);
  }).toPass();
  await expect(page.locator('[data-part="jump-latest"]')).toBeVisible();
  await page.locator('[data-part="jump-latest"]').focus();

  await dropSocket(page);
  await expect(messages).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('line 149');
  await settled(page);
  expect(await top()).toBe(0);
  await expect(page.locator('[data-part="jump-latest"]')).toBeVisible();
  await expect(page.locator('[data-part="jump-latest"]')).toBeFocused();

  // someone at the bottom stays at the bottom
  await page.locator('[data-part="jump-latest"]').click();
  const gap = () => messages.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(gap).toBeLessThan(2);
  await dropSocket(page);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('line 149');
  await settled(page);
  expect(await gap()).toBeLessThan(2);
});

test('an answer that comes back after leaving a session does not paint over the next one', async ({ page }) => {
  let answered = false;
  page.on('websocket', (ws) =>
    ws.on('framereceived', (f) => {
      if (String(f.payload).includes('"effort":"high"')) answered = true;
    }),
  );
  await hookSockets(page);
  await startSession(page, 'second view');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: second view');
  const second = page.url();
  const title = page.locator('[data-part="header"] h1');
  const secondTitle = (await title.textContent()) ?? '';
  await startSession(page, 'first view');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: first view');
  expect(await title.textContent()).not.toBe(secondTitle);

  await holdRequests(page, '"sessions.update"');
  await page.locator('[data-part="effort-pill"]').click();
  await page.locator('[data-part="choice-menu"] [data-part="choice-row"][data-value="high"]').click();
  await page.goto(second);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: second view');
  await expect(title).toHaveText(secondTitle);
  await releaseRequests(page);
  await expect.poll(() => answered).toBe(true);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  await expect(title).toHaveText(secondTitle);
});

test('picking the effort a session already has sends no change', async ({ page }) => {
  const updates: string[] = [];
  page.on('websocket', (ws) =>
    ws.on('framesent', (f) => {
      if (String(f.payload).includes('"sessions.update"')) updates.push(String(f.payload));
    }),
  );
  await page.reload(); // a new socket, so the listener sees its frames
  await startSession(page, 'same effort');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: same effort');
  const pill = page.locator('[data-part="effort-pill"]');
  const current = (await pill.getAttribute('data-effort')) ?? 'default';
  await pill.click();
  await page.locator(`[data-part="choice-menu"] [data-part="choice-row"][data-value="${current}"]`).click();
  await pill.click();
  await page.locator('[data-part="choice-menu"] [data-part="choice-row"][data-value="high"]').click();
  await expect(pill).toHaveAttribute('data-effort', 'high');
  expect(updates).toHaveLength(1);
});

test('with a mouse the rewind and copy buttons show beside the text, not over it', async ({ page }) => {
  // a reply long enough to fill its width, then a short bubble whose last glyph sits at the right edge
  await startSession(page, `a message ${'that keeps going '.repeat(12)}until the end`);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('until the end');
  await page.locator('[data-part="composer-input"]').fill('hi');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hi');
  /** Whether a line of text in the `index`th message of `role` overlaps its `buttonPart`. */
  const covers = (role: string, index: number, buttonPart: string) =>
    page.evaluate(
      ([role, index, buttonPart]) => {
        const msg = document.querySelectorAll(`[data-part="message"][data-role="${role}"]`)[Number(index)];
        const button = msg?.querySelector(`[data-part="${buttonPart}"]`)?.getBoundingClientRect();
        if (!msg || !button) throw new Error(`no ${buttonPart}`);
        const walker = document.createTreeWalker(msg, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          range.selectNodeContents(node);
          for (const r of range.getClientRects())
            if (r.width > 0 && r.left < button.right && r.right > button.left && r.top < button.bottom && r.bottom > button.top)
              return true;
        }
        return false;
      },
      [role, String(index), buttonPart],
    );
  const user = page.locator('[data-part="message"][data-role="user"]').nth(1);
  await user.hover();
  await expect(user.locator('[data-part="rewind"]')).toHaveCSS('opacity', '1');
  expect(await covers('user', 1, 'rewind'), 'rewind over the bubble').toBe(false);
  const reply = page.locator('[data-part="message"][data-role="assistant"]').first();
  await reply.hover();
  await expect(reply.locator('[data-part="msg-copy"]')).toHaveCSS('opacity', '1');
  expect(await covers('assistant', 0, 'msg-copy'), 'copy over the reply').toBe(false);
});

for (const [what, text] of [
  ['a code block', `\`\`\`js\nconst line = '${'x'.repeat(300)}';\n\`\`\`\n\nafter`],
  ['a table', `| name | value |\n| --- | --- |\n| first | ${'wide '.repeat(60)} |\n\nafter`],
]) {
  test(`with a mouse the copy button stays off a reply that opens with ${what}`, async ({ page }) => {
    await startSession(page, 'hi');
    await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hi');
    await page.evaluate(
      async ({ file, text }) => {
        const { renderMarkdown } = await import(file);
        renderMarkdown(document.querySelector('[data-part="message-assistant"] [data-part="md"]'), text);
      },
      { file: '/components/session/markdown.js', text },
    );
    const reply = page.locator('[data-part="message"][data-role="assistant"]').first();
    await reply.hover();
    const copy = reply.locator('[data-part="msg-copy"]');
    await expect(copy).toHaveCSS('opacity', '1');
    const button = await boxOf(copy);
    const block = await boxOf(reply.locator('[data-part="md"] > :first-child'));
    expect(block.width, `${what} has its full width`).toBeGreaterThan(400);
    expect(block.x + block.width, `${what} ends left of the copy button`).toBeLessThanOrEqual(button.x + 0.5);
  });
}

test('on a narrow screen with a mouse a long message keeps its width once the daemon confirms it', async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 800 });
  await hookSockets(page);
  await startSession(page, 'first');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: first');
  await holdRequests(page, '"sessions.send"');
  await page.locator('[data-part="composer-input"]').fill(`a message ${'that keeps going '.repeat(12)}until the end`);
  await page.keyboard.press('Enter');
  const message = page.locator('[data-part="message"][data-role="user"]').last();
  await expect(message).toHaveAttribute('data-pending', 'true');
  const pending = await boxOf(message.locator('[data-part="message-user"]'));
  await releaseRequests(page);
  await expect(message.locator('[data-part="rewind"]')).toHaveCount(1);
  const confirmed = await boxOf(message.locator('[data-part="message-user"]'));
  expect(Math.abs(confirmed.width - pending.width), 'the bubble keeps its width').toBeLessThanOrEqual(0.5);
  expect(Math.abs(confirmed.height - pending.height), 'the text keeps its lines').toBeLessThanOrEqual(0.5);
  const rewind = await boxOf(message.locator('[data-part="rewind"]'));
  expect(rewind.x + rewind.width, 'the rewind button stays left of the bubble').toBeLessThanOrEqual(confirmed.x + 0.5);
});

test('back to a session that is still streaming, the reply so far shows at once, and an export does not repeat it', async ({ page }) => {
  let second = false;
  page.on('websocket', (ws) =>
    ws.on('framereceived', (f) => {
      if (String(f.payload).includes('"] the begin"')) second = true;
    }),
  );
  await page.reload();
  // [long]: the reply comes in three chunks a second apart
  await startSession(page, '[long] the beginning stays');
  const streaming = page.locator('[data-part="message-assistant"][data-streaming="true"]');
  await expect(streaming).toContainText('Echo: [long');
  await page.goto('/#/new');
  await expect(page.locator('[data-part="ns-prompt"]')).toBeVisible();
  // the second chunk arrives while the session is not on screen
  await expect.poll(() => second).toBe(true);
  await page.goBack();
  await expect(streaming).toContainText('Echo: [long] the begin', { timeout: 700 });
  await page.locator('[data-part="session-actions"]').click();
  const download = page.waitForEvent('download');
  await page.locator('[data-part="session-menu"] button', { hasText: 'Export' }).click();
  await download;
  // the reply ends as one message with its text once, whether the export came before or after the last chunk
  const replies = page.locator('[data-part="message-assistant"]', { hasText: 'Echo: [long] the beginning stays' });
  await expect(replies).toHaveText(['Echo: [long] the beginning stays'], { timeout: 5000 });
});
