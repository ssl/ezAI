// A settings change redraws the whole shell; listeners of the old shell must not outlive it.
import { expect, test } from '@playwright/test';
import { choose, login, startSession } from './helpers.ts';

/** The listeners on `window` and on media queries that are still attached, per `target:type`. */
type ListenerCounts = Record<string, number>;

test('shell: after several re-renders a navigation mounts its view once and no listener of an old shell is left', async ({ page }) => {
  await page.addInitScript(() => {
    const live = new Map<string, Set<unknown>>();
    const nameOf = (target: EventTarget) => (target === window ? 'window' : target instanceof MediaQueryList ? 'media' : null);
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      const name = nameOf(this);
      if (name && listener) {
        const key = `${name}:${type}`;
        live.set(key, (live.get(key) ?? new Set()).add(listener));
      }
      return add.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function (type, listener, options) {
      const name = nameOf(this);
      if (name && listener) live.get(`${name}:${type}`)?.delete(listener);
      return remove.call(this, type, listener, options);
    };
    Object.assign(window, { __listeners: () => Object.fromEntries([...live].map(([key, set]) => [key, set.size])) });
  });
  const counts = () => page.evaluate(() => (window as Window & { __listeners?: () => ListenerCounts }).__listeners?.() ?? {});
  const sent: { op: string; params?: { id?: string } }[] = [];
  page.on('websocket', (ws) => {
    ws.on('framesent', (frame) => {
      const parsed: unknown = JSON.parse(String(frame.payload));
      if (typeof parsed === 'object' && parsed !== null && 'op' in parsed && typeof parsed.op === 'string') {
        const params = 'params' in parsed && typeof parsed.params === 'object' && parsed.params !== null ? parsed.params : {};
        sent.push({ op: parsed.op, params: 'id' in params && typeof params.id === 'string' ? { id: params.id } : {} });
      }
    });
  });

  await login(page);
  await startSession(page, 'shell rerender');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: shell rerender');
  const sid = /#\/s\/([^/?]+)/.exec(page.url())?.[1] ?? '';
  expect(sid).not.toBe('');

  await page.goto('/#/settings');
  await expect(page.locator('[data-part="settings-language"]')).toBeVisible();
  const before = await counts();
  expect(before['window:hashchange']).toBe(1);

  // each switch comes back as settings.updated, which redraws the shell
  const settingsLink = page.locator('[data-part="nav-link"][href="#/settings"]');
  for (const [language, label] of [
    ['nl', 'Instellingen'],
    ['en', 'Settings'],
    ['nl', 'Instellingen'],
    ['en', 'Settings'],
  ] as const) {
    await choose(page, 'settings-language', language);
    await expect(settingsLink).toContainText(label);
    await expect(page.locator('html')).toHaveAttribute('lang', language);
    // the toast stack lives outside the shell: a redraw must leave it on the page, named in the language of the moment
    await expect(page.locator('body > [data-part="toasts"]')).toHaveCount(1);
    await expect(page.locator('[data-part="toasts"]')).toHaveAttribute('aria-label', language === 'nl' ? 'Meldingen' : 'Notifications');
  }
  await expect(page.locator('[data-part="app"]')).toHaveCount(1);
  await expect(page.locator('[data-part="sidebar"]')).toHaveCount(1);
  expect(await counts()).toEqual(before);

  sent.length = 0;
  await page.locator(`[data-part="session-item"][href="#/s/${sid}"]`).click();
  await expect(page).toHaveURL(new RegExp(`#/s/${sid}$`));
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: shell rerender');
  await expect(page.locator('[data-part="session-item"][data-active="true"]')).toHaveCount(1);
  await expect.poll(() => sent.filter((frame) => frame.op === 'sessions.commands').length).toBe(1); // the last request of a mount
  expect(sent.filter((frame) => frame.op === 'sessions.get' && frame.params?.id === sid)).toHaveLength(1);
  expect(sent.filter((frame) => frame.op === 'sessions.commands')).toHaveLength(1);
  expect(await counts()).toMatchObject({ 'window:hashchange': 1 });
});
