// The session screen on a phone: a narrow composer and a touch screen without hover.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { boxOf, e2eInfo, login, startSession } from './helpers.ts';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test.beforeEach(async ({ page }) => {
  await login(page);
});

/** Whether the text of a pill fits, rather than ending in an ellipsis. */
const fits = (pill: Locator) =>
  pill
    .locator('span')
    .first()
    .evaluate((el) => el.scrollWidth <= el.clientWidth);

/** Puts a composer exactly where the session screen has its own, in the middle of a turn, with the "from the next message" note up. */
const runningComposer = async (page: Page, model = 'gpt-5') => {
  await startSession(page, 'hi');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hi');
  await page.evaluate(
    async ({ file, model }) => {
      const { createComposer } = await import(file);
      const real = document.querySelector('[data-part="composer"]')?.getBoundingClientRect();
      if (!real) throw new Error('no composer on the session screen');
      const noop = () => {};
      const composer = createComposer({ onSend: noop, onStop: noop, onModel: noop, onMode: noop, onEffort: noop });
      const host = Object.assign(document.createElement('div'), { id: 'parts' });
      host.style.cssText = `position: fixed; left: ${real.left}px; width: ${real.width}px; bottom: 4px; z-index: 10`;
      host.append(composer.el);
      document.body.append(host);
      const session = {
        id: 's1',
        kind: 'code',
        profileId: 'work',
        model,
        status: 'running',
        permissionMode: 'accept-edits',
        turnPermissionMode: 'ask',
        effort: 'high',
      };
      composer.update({ session, profile: null, isRunning: true });
    },
    { file: '/components/session/composer.js', model },
  );
};

/** Fails when the last pill reaches the spinner or the Stop button. */
const expectPillsClear = async (page: Page) => {
  const live = page.locator('#parts [data-part="composer-live"]');
  const send = page.locator('#parts [data-part="composer-send"]');
  await expect(live).toBeVisible();
  await expect(send).toHaveAttribute('data-mode', 'stop');
  const effort = await boxOf(page.locator('#parts [data-part="effort-pill"]'));
  expect(effort.x + effort.width, 'effort pill against the spinner').toBeLessThanOrEqual((await boxOf(live)).x + 0.5);
  expect(effort.x + effort.width, 'effort pill against Stop').toBeLessThanOrEqual((await boxOf(send)).x + 0.5);
};

/** Appends a waiting approval card for a Bash command to the transcript of a new session. */
const bashCard = async (page: Page, command: string) => {
  await startSession(page, 'hi');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hi');
  await page.evaluate(
    async ({ file, cmd }) => {
      const { createApprovalCard } = await import(file);
      const card = createApprovalCard({
        tool: 'Bash',
        input: { command: cmd },
        remember: { kind: 'command', label: cmd },
        onAnswer: async () => {},
      });
      card.el.id = 'probe-card';
      document.querySelector('[data-part="messages"]')?.append(card.el);
    },
    { file: '/components/session/toolcall.js', cmd: command },
  );
  return page.locator('#probe-card');
};

/** Fails when `inner` reaches past any edge of `outer`. */
const expectInside = async (inner: Locator, outer: Locator, what: string) => {
  const a = await boxOf(inner);
  const b = await boxOf(outer);
  expect(a.x, `${what}: left edge`).toBeGreaterThanOrEqual(b.x - 0.5);
  expect(a.x + a.width, `${what}: right edge`).toBeLessThanOrEqual(b.x + b.width + 0.5);
  expect(a.y + a.height, `${what}: bottom edge`).toBeLessThanOrEqual(b.y + b.height + 0.5);
};

for (const width of [360, 390, 430, 440]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test('while the note is up the pills keep their labels and stay clear of the spinner and Stop', async ({ page }) => {
      await runningComposer(page);
      for (const part of ['model-pill', 'mode-pill', 'effort-pill'])
        expect(await fits(page.locator(`#parts [data-part="${part}"]`)), part).toBe(true);
      await expectPillsClear(page);
      // in a composer row of 400 px or less only a few letters would fit, which on the session screen is a viewport below 433 px
      const display = await page.locator('#parts [data-part="mode-next"]').evaluate((el) => getComputedStyle(el).display);
      expect(display === 'none', 'the note is left out').toBe(width < 433);
    });
  });
}

for (const width of [360, 390]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test('with a long model name the pills shrink rather than slide under the spinner and Stop', async ({ page }) => {
      await runningComposer(page, 'claude-sonnet-4-5');
      await expectPillsClear(page);
    });

    test('a long lasting answer wraps inside its card, before and after the click', async ({ page }) => {
      const card = await bashCard(page, 'npm run build -- --filter @scope/some-package --watch --verbose');
      const always = card.locator('[data-action="always"]');
      await expect(always).toHaveText('Always allow “npm run build -- --filter @scope/some-package --watch --verbose” this session');
      await expectInside(always, card, 'always button');
      expect(await always.evaluate((el) => el.scrollWidth <= el.clientWidth), 'the label wraps inside the button').toBe(true);
      await always.click();
      await expect(card).toHaveAttribute('data-state', 'always');
      const status = card.locator('[data-part="approval-status"]');
      await expectInside(status, card, 'settled status');
      const title = await boxOf(card.locator('[data-part="approval-head"] strong'));
      expect(title.height, 'the title keeps to one line').toBeLessThan(30);
    });
  });
}

test('on a touch screen the message buttons sit beside the text instead of over it', async ({ page }) => {
  await startSession(page, 'hi');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hi');
  const rewind = page.locator('[data-part="rewind"]').first();
  await expect(rewind).toBeVisible();
  const bubble = await boxOf(page.locator('[data-part="message-user"]').first());
  const button = await boxOf(rewind);
  expect(button.y, 'the rewind button starts below the bubble').toBeGreaterThanOrEqual(bubble.y + bubble.height);
  const copy = await boxOf(page.locator('[data-part="msg-copy"]').first());
  const reply = await boxOf(page.locator('[data-part="message-assistant"]').last());
  expect(copy.y, 'the copy button starts below the reply').toBeGreaterThanOrEqual(reply.y + reply.height);
});

/** Text fields on screen whose text is under 16px, which makes iOS zoom in when one gets the focus. */
const smallFields = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('input, textarea, select, [contenteditable="true"]')]
      .filter((el) => {
        const type = el.getAttribute('type');
        if (['checkbox', 'radio', 'range', 'hidden', 'file', 'color'].includes(type ?? '')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && Number.parseFloat(getComputedStyle(el).fontSize) < 16;
      })
      .map((el) => el.dataset.part || el.getAttribute('name') || el.tagName.toLowerCase()),
  );

test('on a phone no text field is small enough for iOS to zoom in on it, and nothing scrolls sideways', async ({ page }) => {
  await startSession(page, 'hi');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hi');
  const shown: Record<string, string> = {
    '': 'composer-input',
    '#/new': 'ns-prompt',
    '#/files': 'file-tree',
    '#/memory': 'memory-new',
    '#/prompts': 'prompts-new',
    '#/settings': 'settings-language',
    '#/accounts': 'account-add',
  };
  for (const [path, part] of Object.entries(shown)) {
    if (path) await page.goto(`/${path}`);
    await expect(page.locator(`[data-part="${part}"]`)).toBeVisible();
    expect(await smallFields(page), path || 'session').toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), path || 'session').toBe(true);
  }
  // a swipe along the session strip stays in the strip, and the page cannot be left zoomed in
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overscrollBehaviorX)).toBe('none');
  expect(await page.locator('[data-part="session-list"]').evaluate((el) => getComputedStyle(el).overscrollBehaviorX)).toBe('contain');
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute('content', /maximum-scale=1/);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowX)).toBe('hidden');
  const app = await page.locator('[data-part="app"]').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { position: getComputedStyle(el).position, width: r.width, height: r.height };
  });
  expect(app).toEqual({ position: 'fixed', width: 390, height: 844 });
});

test('on a phone the file editor text box and its coloured copy stay the same size, at 16px', async ({ page }) => {
  const { work } = e2eInfo();
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'phone-zoom.js'), 'const a = 1;\nconsole.log(a);\n');
  await page.goto('/#/files');
  await page.locator('[data-part="file-row"][data-name="phone-zoom.js"] [data-part="file-open"]').click();
  const ta = page.locator('[data-part="editor-textarea"]');
  await expect(ta).toBeVisible();
  const style = (sel: string) =>
    page.locator(sel).evaluate((el) => {
      const s = getComputedStyle(el);
      return `${s.fontSize}/${s.lineHeight}`;
    });
  expect(await style('[data-part="editor-textarea"]')).toBe('16px/24px');
  expect(await style('[data-part="editor-highlight"]')).toBe('16px/24px');
});
