// Parts of the session screen in the real page: focus across redraws, live regions and the names of repeated buttons.
import { expect, type Page, test } from '@playwright/test';
import { daemonRequest, login, startSession } from './helpers.ts';

type PartsWindow = Window & {
  bar: { upsert(task: object): void; reset(list: object[], alive: boolean): void };
  emptied: number;
  fire: (ev: string, data: unknown) => void;
};

const TASK = {
  id: 't1',
  type: 'local_agent',
  description: 'Scan files',
  status: 'running',
  background: false,
  startedAt: '2026-12-08T10:00:00Z',
};

/** An empty box at the end of the page for parts mounted on their own. */
const host = (page: Page) =>
  page.evaluate(() => {
    const el = document.createElement('div');
    el.id = 'parts';
    document.body.append(el);
  });

test.beforeEach(async ({ page }) => {
  await page.clock.install();
  await login(page);
});

test('tasks bar: the focus stays on the toggle and on a stop button when the bar is redrawn; each stop button names its task', async ({
  page,
}) => {
  await host(page);
  await page.evaluate(
    async ([file, task]) => {
      const { createTasksBar } = await import(file);
      const bar = createTasksBar({ stop: () => new Promise(() => {}), onError: () => {} });
      document.getElementById('parts')?.append(bar.el);
      Object.assign(window, { bar });
      bar.reset([task, { ...task, id: 't2', description: 'Run tests' }], true);
    },
    ['/components/session/tasks-bar.js', TASK] as const,
  );
  const toggle = page.locator('#parts [data-part="tasks-toggle"]');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toBeFocused();

  const stop = page.locator('#parts [data-task="t2"] [data-part="task-stop"]');
  await expect(stop).toHaveAccessibleName('Stop: Run tests');
  await expect(page.locator('#parts [data-task="t1"] [data-part="task-stop"]')).toHaveAccessibleName('Stop: Scan files');
  await stop.focus();
  await page.evaluate((task) => (window as unknown as PartsWindow).bar.upsert({ ...task, toolUses: 3 }), TASK);
  await expect(page.locator('#parts [data-task="t1"]')).toContainText('3 tools');
  await expect(stop).toBeFocused();
});

test('send queue: after a delete the focus goes to the next delete button, and after the last one it is handed on', async ({ page }) => {
  await host(page);
  await page.evaluate(async (file) => {
    const { createSendQueue } = await import(file);
    Object.assign(window, { emptied: 0 });
    const queue = createSendQueue({
      onEmptied: () => {
        (window as unknown as PartsWindow).emptied++;
      },
    });
    document.getElementById('parts')?.append(queue.el);
    for (const text of ['one', 'two', 'three']) queue.push(text, []);
  }, '/components/session/send-queue.js');
  const deletes = page.locator('#parts [data-part="queue-delete"]');
  await expect(deletes).toHaveCount(3);
  await expect(deletes.nth(1)).toHaveAccessibleName('Delete: two');
  await deletes.nth(1).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#parts [data-part="queue-text"]')).toHaveText(['one', 'three']);
  await expect(deletes.nth(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(deletes.nth(0)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(deletes).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as PartsWindow).emptied)).toBe(1);
});

test('toasts: one live region; a toast with the focus or the pointer on it stays until they leave', async ({ page }) => {
  await host(page);
  await page.evaluate(async (file) => {
    const { mountNotifications } = await import(file);
    const on: Record<string, (data: unknown) => void> = {};
    const client = {
      on: (ev: string, fn: (data: unknown) => void) => {
        on[ev] = fn;
        return () => {};
      },
    };
    const state = { get: () => ({ sessions: [{ id: 's1', title: 'Some chat' }] }) };
    document.querySelectorAll('[data-part="toasts"]').forEach((el) => {
      el.remove();
    });
    mountNotifications({ client, state });
    Object.assign(window, { fire: (ev: string, data: unknown) => on[ev]?.(data) });
  }, '/components/notifications.js');
  const fire = (data: unknown) => page.evaluate((d) => (window as unknown as PartsWindow).fire('task.done', d), data);
  await fire({ task: { id: 'a', status: 'done', sessionId: 's1', summary: 'All done' } });
  const box = page.locator('[data-part="toasts"]');
  const toast = box.locator('[data-part="toast"]');
  await expect(toast).toHaveCount(1);
  await expect(box).toHaveAttribute('aria-live', 'polite');
  await expect(toast).not.toHaveAttribute('role', /.*/);

  await toast.locator('[data-part="toast-open"]').focus();
  await page.clock.runFor(9000);
  await expect(toast).toHaveCount(1);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.clock.runFor(9000);
  await expect(toast).toHaveCount(0);

  await fire({ task: { id: 'b', status: 'done', sessionId: 's1', summary: 'Again' } });
  await toast.hover();
  await page.clock.runFor(9000);
  await expect(toast).toHaveCount(1);
  await page.mouse.move(0, 0);
  await page.clock.runFor(9000);
  await expect(toast).toHaveCount(0);
});

test('the time of a running turn stays out of the live region', async ({ page }) => {
  await host(page);
  await page.evaluate(async (file) => {
    const { createWorkingRow } = await import(file);
    const messages = document.createElement('div');
    document.getElementById('parts')?.append(messages);
    createWorkingRow(messages, () => {}).render(true);
  }, '/components/session/working-row.js');
  await page.clock.runFor(2000);
  await expect(page.locator('#parts [data-part="working-time"]')).toHaveText('2s');
  await expect(page.locator('#parts [data-part="working-time"]')).toHaveAttribute('aria-hidden', 'true');
  await expect(page.locator('#parts [data-part="working"]')).toHaveAttribute('aria-live', 'polite');
});

test('the sidebar keeps the focus on a session link when another session changes', async ({ page }) => {
  await startSession(page, 'kept in focus');
  const sid = decodeURIComponent(/#\/s\/([^/?]+)/.exec(page.url())?.[1] ?? '');
  await startSession(page, 'changes meanwhile');
  const other = decodeURIComponent(/#\/s\/([^/?]+)/.exec(page.url())?.[1] ?? '');
  const link = page.locator(`[data-part="session-item"][data-session="${sid}"]`);
  await link.focus();
  await daemonRequest('sessions.update', { id: other, title: 'renamed elsewhere' });
  await expect(page.locator(`[data-part="session-item"][data-session="${other}"]`)).toContainText('renamed elsewhere');
  await expect(link).toBeFocused();
});

test('the limit banner is not drawn again for the same state, so its focus and its alert stay', async ({ page }) => {
  await startSession(page, 'trigger [limit]');
  const banner = page.locator('[data-part="limit-banner"]');
  await expect(banner).toBeVisible();
  const sid = decodeURIComponent(/#\/s\/([^/?]+)/.exec(page.url())?.[1] ?? '');
  // a mark outside the markup, so the comparison of the drawn banner does not see it
  await banner.evaluate((el) => Object.assign(el, { marked: true }));
  await banner.locator('[data-action="handover"]').focus();
  await daemonRequest('sessions.update', { id: sid, title: 'limit renamed' });
  await expect(page.locator('[data-part="header"] h1')).toHaveText('limit renamed');
  expect(await banner.evaluate((el) => 'marked' in el)).toBe(true);
  await expect(banner.locator('[data-action="handover"]')).toBeFocused();
});

test('a mode change during a ChatGPT turn says the new mode applies from the next message', async ({ page }) => {
  await host(page);
  const update = (patch: object) =>
    page.evaluate((p) => (window as unknown as { composerUpdate: (patch: object) => void }).composerUpdate(p), patch);
  await page.evaluate(async (file) => {
    const { createComposer } = await import(file);
    const noop = () => {};
    const composer = createComposer({ onSend: noop, onStop: noop, onModel: noop, onMode: noop, onEffort: noop });
    document.getElementById('parts')?.append(composer.el);
    const base = { id: 's1', kind: 'code', profileId: 'work', model: '', status: 'running', permissionMode: 'ask', effort: 'default' };
    Object.assign(window, {
      composerUpdate: (patch: object) => composer.update({ session: { ...base, ...patch }, profile: null, isRunning: true }),
    });
  }, '/components/session/composer.js');
  const note = page.locator('#parts [data-part="mode-next"]');
  const pill = page.locator('#parts [data-part="mode-pill"]');
  await update({});
  await expect(note).toBeHidden();
  await update({ permissionMode: 'accept-edits', turnPermissionMode: 'ask' });
  await expect(note).toHaveText('from the next message');
  await expect(note).toHaveAttribute('title', 'This turn keeps Ask; Accept edits applies from the next message.');
  await expect(pill).toHaveAccessibleDescription('from the next message');
  // the turn ended: session.updated comes without it
  await update({ permissionMode: 'accept-edits', status: 'idle' });
  await expect(note).toBeHidden();
  await expect(pill).not.toHaveAttribute('aria-describedby', /.*/);
});

test('the composer status and the working row show the elapsed time of a turn in one format', async ({ page }) => {
  await host(page);
  await page.evaluate(
    async ([composerFile, rowFile]) => {
      const [{ createComposer }, { createWorkingRow }] = await Promise.all([import(composerFile), import(rowFile)]);
      const noop = () => {};
      const composer = createComposer({ onSend: noop, onStop: noop, onModel: noop, onMode: noop, onEffort: noop });
      const messages = document.createElement('div');
      document.getElementById('parts')?.append(messages, composer.el);
      const session = { id: 's1', kind: 'code', profileId: 'work', model: '', status: 'running', permissionMode: 'ask', effort: 'default' };
      composer.update({ session, profile: null, isRunning: true });
      createWorkingRow(messages, noop).render(true);
    },
    ['/components/session/composer.js', '/components/session/working-row.js'] as const,
  );
  await page.clock.runFor(65_000);
  await expect(page.locator('#parts [data-part="working-time"]')).toHaveText('1m 5s');
  await expect(page.locator('#parts [data-part="live-text"]')).toHaveText('Running, 1m 5s');
});
