// A long session opens on its newest page, at the bottom, and pages back as the reader scrolls up.
import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import type { SessionMessage } from '../protocol/index.ts';
import { dropSocket, holdRequests, hookSockets, login, releaseRequests, sentCount } from './helpers.ts';
import { seedLongSession } from './long-session.ts';

const PAGE = 50;
const list = '[data-part="messages"]';

/** Ids of the messages on screen, oldest first, without the session prefix. */
const shownIds = (page: Page) =>
  page.evaluate(
    (sel) => [
      ...new Set(
        [...document.querySelectorAll<HTMLElement>(`${sel} [data-part="message"][data-id]`)].map((el) =>
          String(el.dataset.id).replace(/^.*-(m\d+)$/, '$1'),
        ),
      ),
    ],
    list,
  );

/** Opens the session from within the app and reports, for the first 30 frames that show its messages, how far from the bottom each was. */
async function openAndWatch(page: Page, id: string) {
  await page.goto('/#/new');
  await expect(page.locator('[data-part="ns-prompt"]')).toBeVisible();
  return page.evaluate(
    ({ sid, sel }) =>
      new Promise<{ fromBottom: number; gaps: number[] }>((done) => {
        const gaps: number[] = [];
        let first: number | null = null;
        const tick = () => {
          const el = document.querySelector<HTMLElement>(sel);
          if (el?.querySelector('[data-part="message"]') && !el.hasAttribute('aria-busy')) {
            const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
            first ??= gap;
            gaps.push(gap);
            if (gaps.length >= 30) {
              done({ fromBottom: first, gaps });
              return;
            }
          }
          requestAnimationFrame(tick);
        };
        location.hash = `#/s/${sid}`;
        requestAnimationFrame(tick);
      }),
    { sid: id, sel: list },
  );
}

/** Scrolls to the top and waits for the next older page; returns how far the message that was at the top moved. */
const pageBack = (page: Page) =>
  page.evaluate(async (sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) throw new Error('no message list');
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    el.scrollTop = 0;
    await frame();
    const rows = () => el.querySelectorAll('[data-part="message"][data-id]');
    const anchor = rows()[0] as HTMLElement;
    const was = anchor.getBoundingClientRect().top;
    const count = rows().length;
    for (let i = 0; i < 300 && rows().length === count; i++) await frame();
    return { moved: anchor.getBoundingClientRect().top - was, added: rows().length - count };
  }, list);

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('a long session opens on its newest page, already at the bottom: no frame shows the top, nothing scrolls past', async ({ page }) => {
  // 1204 messages: the last question has a picture, near enough to the bottom to load right after the first frame
  const s = await seedLongSession(1204);
  try {
    const watched = await openAndWatch(page, s.id);
    expect(watched.fromBottom, 'the first frame with messages is at the bottom').toBeLessThan(2);
    expect(Math.max(...watched.gaps), 'and so is every frame after it: nothing eases down').toBeLessThan(2);
    const ids = await shownIds(page);
    expect(ids).toHaveLength(PAGE);
    expect(ids.at(-1)).toBe('m1203');
    expect(ids[0]).toBe(`m${1204 - PAGE}`);
    await expect(page.locator(`${list} [data-part="message-image"]`)).toHaveCount(1);
    await expect
      .poll(() =>
        page.evaluate((sel) => {
          const el = document.querySelector<HTMLElement>(sel);
          const img = el?.querySelector<HTMLImageElement>('[data-part="message-image"]');
          return !!img?.naturalWidth && !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 2;
        }, list),
      )
      .toBe(true);
    await expect(page.locator('[data-part="jump-latest"]')).toBeHidden();
  } finally {
    await s.drop();
  }
});

test('scrolling up loads older pages above, keeps the message in view where it was, and stops at the start', async ({ page }) => {
  const s = await seedLongSession(130);
  try {
    await hookSockets(page);
    await page.goto(`/#/s/${s.id}`);
    await expect.poll(() => shownIds(page)).toHaveLength(PAGE);
    const more = page.locator(`${list} > [data-part="history-more"]`);

    // while a page is on its way the row at the top says so
    await holdRequests(page, 'sessions.messages');
    await page.locator(list).evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(more).toContainText('Loading earlier messages');
    await releaseRequests(page);
    await expect.poll(() => shownIds(page)).toHaveLength(2 * PAGE);

    const step = await pageBack(page);
    expect(step.added).toBe(130 - 2 * PAGE);
    expect(Math.abs(step.moved), 'the message at the top stays put').toBeLessThan(1);
    await expect(more).toHaveCount(0);
    const ids = await shownIds(page);
    expect(ids).toEqual(Array.from({ length: 130 }, (_, i) => `m${i}`));
    // a reconnect draws the same rows again, so the reader keeps their place
    const top = await page.locator(list).evaluate((el) => el.scrollTop);
    await dropSocket(page);
    await expect.poll(() => shownIds(page)).toHaveLength(130);
    expect(Math.abs((await page.locator(list).evaluate((el) => el.scrollTop)) - top)).toBeLessThan(2);
  } finally {
    await s.drop();
  }
});

/** Resolves once the page has drawn twice and run what was queued meanwhile, such as intersection observers. */
const afterFrames = (page: Page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));

for (const [who, anchor] of [
  ['the browser keeps', 'auto'],
  ['without scroll anchoring the app keeps', 'none'],
] as const) {
  test(`a picture in the history is fetched within 800 px of the list, before it shows; ${who} the reader's place`, async ({ page }) => {
    // 130 messages: the newest page holds a question with a picture (m100) some screens above the bottom
    const s = await seedLongSession(130);
    try {
      await hookSockets(page);
      await page.goto(`/#/s/${s.id}`);
      await expect.poll(() => shownIds(page)).toHaveLength(PAGE);
      const img = page.locator(`${list} [data-id="${s.id}-m100"] [data-part="message-image"]`);
      await expect(img).toHaveCount(1);
      await page.locator(list).evaluate((el, a) => {
        el.style.overflowAnchor = a;
      }, anchor);
      await afterFrames(page);
      expect(await sentCount(page, '"sessions.image"'), 'far from the screen it waits').toBe(0);

      // scrolled up to 400 px below the picture: it is fetched though not yet on screen
      const was = await img.evaluate((pic) => {
        const el = pic.closest<HTMLElement>('[data-part="messages"]');
        if (!el) throw new Error('no message list');
        el.scrollTop += pic.getBoundingClientRect().bottom - el.getBoundingClientRect().top + 400;
        const top = el.getBoundingClientRect().top;
        const row = [...el.children].find((r) => r.getBoundingClientRect().top >= top);
        row?.setAttribute('data-e2e-anchor', '');
        return { row: row?.getBoundingClientRect().top ?? 0, height: pic.getBoundingClientRect().height };
      });
      await expect.poll(() => img.evaluate((pic) => (pic as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await afterFrames(page);
      expect(await sentCount(page, '"sessions.image"')).toBe(1);
      const now = await img.evaluate((pic) => {
        const el = pic.closest<HTMLElement>('[data-part="messages"]');
        const row = el?.querySelector('[data-e2e-anchor]');
        return {
          row: row?.getBoundingClientRect().top ?? 0,
          height: pic.getBoundingClientRect().height,
          above: pic.getBoundingClientRect().bottom <= (el?.getBoundingClientRect().top ?? 0),
        };
      });
      expect(now.above, 'it arrived before it came on screen').toBe(true);
      expect(now.height, 'and it grew the list above the reader').toBeGreaterThan(was.height);
      expect(Math.abs(now.row - was.row), 'the row the reader looks at stays put').toBeLessThan(1);
    } finally {
      await s.drop();
    }
  });
}

test('a picture that could not be fetched is a Retry button in its place, and a tap fetches it again', async ({ page }) => {
  // the first sessions.image fails, as when the daemon is busy or the link drops
  await page.addInitScript(() => {
    let failed = false;
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      override send(data: Parameters<WebSocket['send']>[0]) {
        const frame = typeof data === 'string' ? JSON.parse(data) : null;
        if (frame?.op !== 'sessions.image' || failed) return super.send(data);
        failed = true;
        const reply = { id: frame.id, ok: false, error: { code: 'unavailable', message: 'busy' } };
        setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })));
      }
    };
  });
  const s = await seedLongSession(4);
  try {
    await hookSockets(page);
    await page.goto(`/#/s/${s.id}`);
    const retry = page.locator(`${list} [data-part="message-image-retry"]`);
    const img = page.locator(`${list} [data-part="message-image"]`);
    await expect(retry).toHaveText('Retry');
    await expect(img).toHaveCount(0);
    await retry.focus();
    await page.keyboard.press('Enter');
    await expect(retry).toHaveCount(0);
    await expect.poll(() => img.evaluate((pic) => (pic as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(img).toBeFocused();
    expect(await sentCount(page, '"sessions.image"')).toBe(2);
  } finally {
    await s.drop();
  }
});

test('find in page brings the whole history on screen first', async ({ page }) => {
  const s = await seedLongSession(180);
  try {
    await page.goto(`/#/s/${s.id}`);
    await expect.poll(() => shownIds(page)).toHaveLength(PAGE);
    await page.keyboard.press('ControlOrMeta+f');
    await expect.poll(() => shownIds(page)).toHaveLength(180);
    await expect(page.locator(`${list} > [data-part="history-more"]`)).toHaveCount(0);
  } finally {
    await s.drop();
  }
});

test('export writes every message, also those never loaded on screen', async ({ page }) => {
  const s = await seedLongSession(140, 'Exported long session');
  try {
    await page.goto(`/#/s/${s.id}`);
    await expect.poll(() => shownIds(page)).toHaveLength(PAGE);
    await page.locator('[data-part="session-actions"]').click();
    const download = page.waitForEvent('download');
    await page.locator('[data-part="session-menu"] button', { hasText: 'Export' }).click();
    const text = readFileSync(String(await (await download).path()), 'utf8');
    expect(text.match(/^## (?!Answer)/gm), 'one heading per message').toHaveLength(140);
    expect(text).toContain('Question 0:');
    expect(text).toContain('## Answer 34');
  } finally {
    await s.drop();
  }
});

test('an older message, once loaded, can be rewound to', async ({ page }) => {
  const s = await seedLongSession(120);
  try {
    await hookSockets(page);
    await page.goto(`/#/s/${s.id}`);
    await expect.poll(() => shownIds(page)).toHaveLength(PAGE);
    await pageBack(page);
    await expect.poll(() => shownIds(page)).toContain('m20');
    await holdRequests(page, 'sessions.rewind');
    const older = page.locator(`${list} [data-part="message"][data-id="${s.id}-m20"]`);
    await older.scrollIntoViewIfNeeded();
    await older.hover();
    await older.locator('[data-part="rewind"]').click();
    await page.locator('[data-part="session-menu"] button', { hasText: 'Rewind files to here' }).click();
    const sent = await page.evaluate(() =>
      (window as unknown as { __e2eSockets: { queue: [WebSocket, string][] } }).__e2eSockets.queue.map(([, data]) => JSON.parse(data)),
    );
    expect(sent.map((f) => [f.op, f.params.messageId])).toEqual([['sessions.rewind', `${s.id}-m20`]]);
  } finally {
    await s.drop();
  }
});

test('a file named in the chat is looked for in the folders of newer tool calls before those of an older page', async ({ page }) => {
  const tried = await page.evaluate(async () => {
    const path = '/components/session/file-links.js';
    const { createFileLinks } = await import(path);
    const paths: string[] = [];
    const messages = document.createElement('div');
    const link = Object.assign(document.createElement('code'), { textContent: 'x.ts' });
    link.dataset.file = 'x.ts';
    messages.append(link);
    document.body.append(messages);
    const client = {
      request: async (_op: string, params: { path: string }) => {
        paths.push(params.path);
        throw Object.assign(new Error('missing'), { code: 'not_found' });
      },
    };
    const links = createFileLinks({ client, messages, cwd: () => null, show: () => {}, notice: () => {} });
    links.noteDirs({ file_path: '/new/p/a.ts' }, false);
    links.noteDirs({ file_path: '/old/q/b.ts' }, true);
    link.click();
    for (let i = 0; i < 20 && paths.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
    messages.remove();
    return paths;
  });
  expect(tried).toEqual(['x.ts', '/new/p/x.ts', '/old/q/x.ts']);
});

const STEPS = 40;
/** A subagent's call with its steps, and a command with an output longer than a page of history carries. */
const agentMessage: SessionMessage = {
  id: 'agent',
  role: 'assistant',
  createdAt: '2026-01-02T00:00:00.000Z',
  parts: [
    { type: 'tool_use', toolUseId: 'agent-call', name: 'Task', input: { description: 'Look around' } },
    ...Array.from({ length: STEPS }, (_, i): SessionMessage['parts'] => [
      { type: 'tool_use', toolUseId: `step${i}`, name: 'Bash', input: { command: `ls dir${i}` }, parentToolUseId: 'agent-call' },
      { type: 'tool_result', toolUseId: `step${i}`, content: `found ${i}`, parentToolUseId: 'agent-call' },
    ]).flat(),
    { type: 'tool_use', toolUseId: 'big-call', name: 'Bash', input: { command: 'cat big.log' } },
    { type: 'tool_result', toolUseId: 'big-call', content: `${'line\n'.repeat(3000)}the very end` },
  ],
};

test('a session seen before shows its text without waiting for the daemon', async ({ page }) => {
  const a = await seedLongSession(60, 'Seen before');
  const b = await seedLongSession(8, 'The other');
  try {
    await hookSockets(page);
    await page.goto(`/#/s/${a.id}`);
    await expect.poll(() => shownIds(page)).toHaveLength(PAGE);
    await page.goto(`/#/s/${b.id}`);
    await expect.poll(() => shownIds(page)).toHaveLength(8);
    await holdRequests(page, '"sessions.get"');
    await page.goto(`/#/s/${a.id}`);
    await expect.poll(async () => (await shownIds(page)).at(-1)).toBe('m59');
    await expect(page.locator('[data-part="composer"] textarea')).toBeVisible();
    await releaseRequests(page);
    await expect.poll(() => shownIds(page)).toHaveLength(PAGE);
  } finally {
    await a.drop();
    await b.drop();
  }
});

test("a subagent's steps are counted and drawn once opened; an output that came short is completed", async ({ page }) => {
  const s = await seedLongSession(4, 'Subagent', [agentMessage]);
  try {
    await page.goto(`/#/s/${s.id}`);
    const steps = page.locator('[data-part="subagent-steps"]');
    await expect(steps.locator('[data-part="subagent-count"]')).toHaveText(`(${STEPS})`);
    const cards = steps.locator('[data-part="subagent-list"] > *');
    await expect(cards).toHaveCount(0);
    await steps.locator('summary').click();
    await expect(cards).toHaveCount(STEPS);
    await expect(steps.locator('[data-part="subagent-count"]')).toHaveText(`(${STEPS})`);

    const big = page.locator('[data-part="tool-call"]', { hasText: 'cat big.log' }).last();
    await expect(big.locator('[data-part="tool-output"] pre')).not.toContainText('the very end');
    await big.locator('[data-part="tool-toggle"]').click();
    await expect(big.locator('[data-part="tool-output"] pre')).toContainText('the very end');
  } finally {
    await s.drop();
  }
});
