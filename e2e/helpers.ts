import { readFileSync } from 'node:fs';
import { expect, type Locator, type Page } from '@playwright/test';
import { E2E_HOST, E2E_INFO_FILE } from './env.ts';

export function e2eInfo(): { token: string; work: string } {
  return JSON.parse(readFileSync(E2E_INFO_FILE, 'utf8'));
}

export async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`no bounding box for ${locator}`);
  return box;
}

/** Puts back what earlier tests may have changed: the UI language, the choices a new session starts with and the master's log. */
async function resetState() {
  const ws = new WebSocket(`ws://${E2E_HOST}/ws`);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify({ op: 'auth', token: e2eInfo().token }));
    ws.onmessage = (m) => {
      const f = JSON.parse(String(m.data));
      if (f.ev === 'auth.ok') {
        ws.send(JSON.stringify({ id: 1, op: 'store.delete', params: { key: 'ui.last' } }));
        ws.send(JSON.stringify({ id: 3, op: 'master.clear', params: {} }));
        ws.send(JSON.stringify({ id: 2, op: 'settings.update', params: { language: 'en' } }));
      } else if (f.id === 2) {
        ws.close();
        resolve();
      }
    };
    ws.onerror = () => reject(new Error('could not reach the e2e daemon'));
  });
}

/** One request to the e2e daemon over a connection of its own, as another client would make it. */
export async function daemonRequest(op: string, params: object = {}): Promise<unknown> {
  const ws = new WebSocket(`ws://${E2E_HOST}/ws`);
  return new Promise((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify({ op: 'auth', token: e2eInfo().token }));
    ws.onmessage = (m) => {
      const f = JSON.parse(String(m.data));
      if (f.ev === 'auth.ok') ws.send(JSON.stringify({ id: 1, op, params }));
      else if (f.id === 1) {
        ws.close();
        if (f.error) reject(new Error(f.error.message ?? 'request failed'));
        else resolve(f.result);
      }
    };
    ws.onerror = () => reject(new Error('could not reach the e2e daemon'));
  });
}

export async function login(page: Page) {
  await resetState();
  await page.goto(`/#token=${e2eInfo().token}`);
  await expect(page.locator('[data-part="app"]')).toBeVisible();
}

/** Picks `value` in the choice menu behind `[data-part=part]`. */
export async function choose(page: Page, part: string, value: string) {
  await page.locator(`[data-part="${part}"]`).click();
  await page.locator(`[data-part="choice-menu"] [data-part="choice-row"][data-value="${value}"]`).click();
}

export async function setFolder(page: Page, path: string) {
  await page.locator('[data-part="ns-cwd"]').click();
  await expect(page.locator('[data-part="cwd-list"] > *').first()).toBeVisible(); // typing before the start folder has loaded would be overwritten
  await page.locator('[data-part="cwd-input"]').fill(path);
  await page.locator('[data-part="cwd-input"]').press('Enter');
  await expect(page.locator('[data-part="ns-cwd"]')).toHaveAttribute('data-value', path);
}

export async function startSession(page: Page, prompt: string, profile = 'personal') {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', profile);
  await setFolder(page, e2eInfo().work);
  await page.locator('[data-part="ns-prompt"]').fill(prompt);
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
}

type SocketHooks = { sockets: WebSocket[]; held: string; queue: [WebSocket, string][]; sent: string[]; open: Map<WebSocket, Set<unknown>> };
type Hooked = Window & { __e2eSockets: SocketHooks };

/** Reloads the page with a hook on its connection to the daemon, for `dropSocket`, `holdRequests` and `sentCount`. */
export async function hookSockets(page: Page) {
  await page.addInitScript(() => {
    const hooks: SocketHooks = { sockets: [], held: '', queue: [], sent: [], open: new Map() };
    Object.assign(window, { __e2eSockets: hooks });
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        hooks.sockets.push(this);
        const open = new Set<unknown>();
        hooks.open.set(this, open);
        this.addEventListener('message', (e) => {
          if (typeof e.data === 'string') open.delete(JSON.parse(e.data).id);
        });
      }
      override send(data: Parameters<WebSocket['send']>[0]) {
        if (typeof data === 'string') {
          hooks.sent.push(data);
          const id = JSON.parse(data).id;
          if (id !== undefined) hooks.open.get(this)?.add(id);
        }
        if (hooks.held && typeof data === 'string' && data.includes(hooks.held)) {
          hooks.queue.push([this, data]);
          return;
        }
        super.send(data);
      }
    };
  });
  await page.reload();
  await expect(page.locator('[data-part="app"]')).toBeVisible();
}

/** How many frames sent so far contain `text`, such as an op name. */
export const sentCount = (page: Page, text: string) =>
  page.evaluate((t) => (window as unknown as Hooked).__e2eSockets.sent.filter((d) => d.includes(t)).length, text);

/** Resolves once every request on the newest connection has its answer. */
export const allAnswered = (page: Page) =>
  expect
    .poll(() =>
      page.evaluate(() => {
        const hooks = (window as unknown as Hooked).__e2eSockets;
        const ws = hooks.sockets.at(-1);
        return ws ? (hooks.open.get(ws)?.size ?? 0) : 0;
      }),
    )
    .toBe(0);

/** Keeps back every request whose frame contains `text`, so it stays unanswered; '' lets new ones through again. */
export const holdRequests = (page: Page, text: string) =>
  page.evaluate((t) => {
    (window as unknown as Hooked).__e2eSockets.held = t;
  }, text);

/** Sends the requests `holdRequests` kept back on a connection that is still open. */
export const releaseRequests = (page: Page) =>
  page.evaluate(() => {
    const hooks = (window as unknown as Hooked).__e2eSockets;
    hooks.held = '';
    for (const [ws, data] of hooks.queue.splice(0)) if (ws.readyState === WebSocket.OPEN) ws.send(data);
  });

/** Closes the connection; resolves once the app has opened a new one. */
export async function dropSocket(page: Page) {
  const count = () => page.evaluate(() => (window as unknown as Hooked).__e2eSockets.sockets.length);
  const before = await count();
  await page.evaluate(() => (window as unknown as Hooked).__e2eSockets.sockets.at(-1)?.close());
  await expect.poll(count, { timeout: 15_000 }).toBeGreaterThan(before);
}
