// The Electron app against the e2e daemon.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { chromium, _electron as electron, expect, test } from '@playwright/test';
import { CDP_PORT, E2E_DIR, E2E_HOST, E2E_URL } from './env.ts';
import { daemonRequest, e2eInfo, setFolder } from './helpers.ts';

const require = createRequire(import.meta.url);

/** `require('electron')` in plain Node resolves to the path of the Electron binary. */
const electronPath: string = require('electron');

/** The part of `window.ezaiDesktop` these tests call (the web types do not cover e2e). */
type Bridge = {
  browser: {
    activate(sid: string, tabId: string): Promise<void>;
    closeTab(sid: string, tabId: string): Promise<void>;
    tabs(sid: string): Promise<unknown>;
  };
};

/** Starts the desktop app against the e2e daemon, on the given profile folder; `switches` are extra Chromium switches. */
const launch = (userData: string, switches: string[] = []) =>
  electron.launch({
    executablePath: electronPath,
    args: ['desktop/main.cjs', ...switches],
    env: {
      ...process.env,
      EZAI_URL: E2E_URL,
      EZAI_TOKEN: e2eInfo().token,
      EZAI_DESKTOP_CDP_PORT: String(CDP_PORT),
      // the app is single-instance per profile folder, and an installed ezAI may be running
      EZAI_DESKTOP_USER_DATA: userData,
      EZAI_DESKTOP_HIDDEN: '1',
    },
  });

let userData = '';
test.beforeEach(() => {
  mkdirSync(E2E_DIR, { recursive: true });
  userData = mkdtempSync(join(E2E_DIR, 'desktop-'));
});
test.afterEach(() => {
  rmSync(userData, { recursive: true, force: true });
});

test('desktop app: session with browser shows a native view; URL bar drives it; daemon binding works', async () => {
  const app = await launch(userData);
  try {
    const win = await app.firstWindow();
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible({ timeout: 20_000 });
    expect(await win.evaluate(() => !!(window as Window & { ezaiDesktop?: { browser?: unknown } }).ezaiDesktop?.browser)).toBe(true);
    await win.evaluate(() => {
      location.hash = '#/new';
    });
    await win.locator('[data-part="ns-profile"]').click();
    await win.locator('[data-part="choice-row"][data-value="personal"]').click();
    await setFolder(win, e2eInfo().work);
    await win.locator('[data-part="ns-prompt"]').fill('desktop browser');
    await win.locator('[data-part="ns-submit"]').click();
    await expect(win.locator('[data-part="message-assistant"]').last()).toContainText('Echo: desktop browser');
    await win.locator('[data-part="browser-toggle"]').click();
    const pane = win.locator('[data-part="browser-pane"][data-mode="desktop"]');
    await expect(pane).toBeVisible();
    await expect(pane.locator('[data-part="browser-stage"]')).toBeVisible();
    await expect(pane.locator('[data-part="browser-error"]')).toHaveText('');
    await pane.locator('[data-part="browser-url"]').fill(`${E2E_HOST}/healthz`);
    await pane.locator('[data-part="browser-url"]').press('Enter');
    await expect
      .poll(() => app.evaluate(({ webContents }) => webContents.getAllWebContents().map((w) => w.getURL())), { timeout: 15_000 })
      .toContain(`${E2E_URL}/healthz`);
    await expect(pane.locator('[data-part="browser-url"]')).toHaveValue(`${E2E_URL}/healthz`);
    await expect(pane.locator('[data-part="browser-tab"]')).toHaveCount(1);
    await pane.locator('[data-part="browser-tab-new"]').click();
    await expect(pane.locator('[data-part="browser-tab"]')).toHaveCount(2);
    await expect(pane.locator('[data-part="browser-tab"][data-active="true"]')).toHaveCount(1);
    await expect(pane.locator('[data-part="browser-url"]')).toHaveValue('');
    await pane.locator('[data-part="browser-tab-select"]').first().click();
    await expect(pane.locator('[data-part="browser-url"]')).toHaveValue(`${E2E_URL}/healthz`);
    await pane.locator('[data-part="browser-tab"]').nth(1).locator('[data-part="browser-tab-close"]').click();
    await expect(pane.locator('[data-part="browser-tab"]')).toHaveCount(1);
    // closing a tab can change the strip, and so the stage: the view follows a frame later
    const offset = async () => {
      const stage = await pane.locator('[data-part="browser-stage"]').boundingBox();
      const bounds = await app.evaluate(({ BrowserWindow }) => {
        const v = BrowserWindow.getAllWindows()[0]?.contentView.children.find((c) => c.getVisible?.());
        return v ? v.getBounds() : null;
      });
      if (!bounds || !stage) return Number.POSITIVE_INFINITY;
      return Math.max(Math.abs(bounds.x - stage.x), Math.abs(bounds.height - stage.height));
    };
    await expect.poll(offset, { timeout: 5_000 }).toBeLessThan(2);
    const bounds = await app.evaluate(({ BrowserWindow }) => {
      const v = BrowserWindow.getAllWindows()[0]?.contentView.children.find((c) => c.getVisible?.());
      return v ? v.getBounds() : null;
    });
    if (!bounds) throw new Error('the native view has no bounds');

    // the native view is drawn above the page, so a toast has to sit beside it while the view stays up
    await win.evaluate(() => {
      const toast = document.createElement('div');
      toast.dataset.part = 'toast';
      toast.textContent = 'The model was switched';
      document.querySelector('[data-part="toasts"]')?.append(toast);
    });
    const toast = win.locator('[data-part="toast"]');
    await expect
      .poll(async () => ((await toast.boundingBox())?.x ?? 1e9) + ((await toast.boundingBox())?.width ?? 0))
      .toBeLessThanOrEqual(bounds.x);
    const shown = await app.evaluate(({ BrowserWindow }) => {
      const v = BrowserWindow.getAllWindows()[0]?.contentView.children.find((c) => c.getVisible?.());
      return v ? v.getBounds() : null;
    });
    expect(shown).toEqual(bounds);
  } finally {
    await app.close();
  }
});

test('desktop app: permissions are denied unless the app uses them; asking about an unknown session creates nothing', async () => {
  const app = await launch(userData);
  try {
    const win = await app.firstWindow();
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible({ timeout: 20_000 });
    const state = (name: string) =>
      win.evaluate(async (n) => (await navigator.permissions.query({ name: n as PermissionName })).state, name);
    expect(await state('geolocation')).toBe('denied');
    expect(await state('camera')).toBe('denied');
    expect(await state('notifications')).toBe('granted');
    // a session nobody opened has no tabs, and activating one there must not create an entry
    const tabs = await win.evaluate(async () => {
      const d = (window as Window & { ezaiDesktop?: Bridge }).ezaiDesktop;
      if (!d) throw new Error('no desktop bridge');
      await d.browser.activate('no-such-session', 't1');
      await d.browser.closeTab('no-such-session', 't1');
      return d.browser.tabs('no-such-session');
    });
    expect(tabs).toEqual({ active: null, tabs: [] });
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.contentView.children.length ?? -1)).toBe(0);
  } finally {
    await app.close();
  }
});

test('desktop app: a second start on the same profile folder quits and leaves the first running', async () => {
  const app = await launch(userData);
  try {
    const win = await app.firstWindow();
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible({ timeout: 20_000 });
    // the second instance quits either before Playwright has hold of it (launch rejects) or right after
    const second = await launch(userData).catch(() => null);
    if (second) {
      try {
        await second.waitForEvent('close', { timeout: 15_000 });
      } catch (e) {
        await second.close();
        throw e;
      }
    }
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible();
  } finally {
    await app.close();
  }
});

// only macOS keeps the app running once its last window is closed; elsewhere closing it quits the app
test('desktop app: a second start after the window was closed opens a new window', async () => {
  test.skip(process.platform !== 'darwin', 'macOS only');
  const app = await launch(userData);
  try {
    const win = await app.firstWindow();
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible({ timeout: 20_000 });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.destroy());
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
    const second = await launch(userData).catch(() => null);
    if (second) await second.waitForEvent('close', { timeout: 15_000 }).catch(() => second.close());
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), { timeout: 15_000 }).toBe(1);
  } finally {
    await app.close();
  }
});

/** One request to the debugging port with the given headers; the status, 101 when it became a WebSocket. */
const cdpStatus = (path: string, headers: Record<string, string>) =>
  new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: CDP_PORT, path, headers, agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('error', reject);
    req.end();
  });

test('desktop app: the debugging port is for this machine and not for web pages, whatever switches the app was started with', async () => {
  const app = await launch(userData, ['--remote-allow-origins=*', '--remote-debugging-address=0.0.0.0']);
  try {
    const win = await app.firstWindow();
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible({ timeout: 20_000 });
    const switches = await app.evaluate(({ app: a }) => ({
      port: a.commandLine.getSwitchValue('remote-debugging-port'),
      address: a.commandLine.getSwitchValue('remote-debugging-address'),
      origins: a.commandLine.hasSwitch('remote-allow-origins'),
    }));
    expect(switches).toEqual({ port: String(CDP_PORT), address: '127.0.0.1', origins: false });

    // DNS rebinding: a request with a foreign Host header gets nothing
    expect(await cdpStatus('/json/list', { Host: `127.0.0.1:${CDP_PORT}` })).toBe(200);
    expect(await cdpStatus('/json/list', { Host: `evil.example:${CDP_PORT}` })).toBe(500);
    // a WebSocket from a page carries an Origin and is refused; the daemon sends none
    const targets: { webSocketDebuggerUrl: string }[] = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const path = new URL(targets[0]?.webSocketDebuggerUrl ?? '').pathname;
    const upgrade = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    };
    for (const origin of ['https://evil.example', 'http://localhost:3000', E2E_URL]) {
      expect(await cdpStatus(path, { ...upgrade, Origin: origin }), origin).toBe(403);
    }
    expect(await cdpStatus(path, upgrade)).toBe(101);
  } finally {
    await app.close();
  }
});

test('desktop app: a page alert or confirm shows in the panel instead of freezing the app window', async () => {
  test.setTimeout(90_000);
  const site = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    const script =
      req.url === '/alert'
        ? 'alert("Saved.\\nAll good."); document.title = "after alert"'
        : 'document.title = "answer " + confirm("Delete everything?")';
    res.end(`<h1>Page</h1><script>setTimeout(() => { ${script} }, 300)</script>`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const address = site.address();
  const page = `127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const app = await launch(userData);
  try {
    // this test's own hold on the app would dismiss every dialog itself
    app.context().on('dialog', () => {});
    // Electron's own message box would be modal to the whole app
    await app.evaluate(({ dialog }) => {
      const g = globalThis as typeof globalThis & { boxes?: number };
      g.boxes = 0;
      dialog.showMessageBox = (async () => {
        g.boxes = (g.boxes ?? 0) + 1;
        return { response: 0, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    });
    const win = await app.firstWindow();
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible({ timeout: 20_000 });
    await win.evaluate(() => {
      location.hash = '#/new';
    });
    await win.locator('[data-part="ns-profile"]').click();
    await win.locator('[data-part="choice-row"][data-value="personal"]').click();
    await setFolder(win, e2eInfo().work);
    await win.locator('[data-part="ns-prompt"]').fill('page dialogs');
    await win.locator('[data-part="ns-submit"]').click();
    await expect(win.locator('[data-part="message-assistant"]').last()).toContainText('Echo: page dialogs');
    await win.locator('[data-part="browser-toggle"]').click();
    const pane = win.locator('[data-part="browser-pane"][data-mode="desktop"]');
    const url = pane.locator('[data-part="browser-url"]');
    const dlg = pane.locator('[data-part="browser-dialog"]');
    const viewShown = () =>
      app.evaluate(({ BrowserWindow }) => !!BrowserWindow.getAllWindows()[0]?.contentView.children.some((c) => c.getVisible?.()));
    const viewTitle = () =>
      app.evaluate(
        ({ webContents }, host) =>
          webContents
            .getAllWebContents()
            .find((w) => w.getURL().includes(host))
            ?.getTitle(),
        page,
      );
    const go = async (path: string) => {
      await url.fill(`${page}${path}`);
      await url.press('Enter');
    };

    await go('/confirm');
    await expect(dlg).toBeVisible({ timeout: 15_000 });
    await expect(dlg.locator('[data-part="browser-dialog-origin"]')).toHaveText(page);
    await expect(dlg.locator('[data-part="browser-dialog-message"]')).toHaveText('Delete everything?');
    expect(await viewShown()).toBe(false);
    // the rest of the app takes clicks and typing meanwhile
    await url.click();
    await url.fill('typing works');
    await expect(url).toHaveValue('typing works');
    await dlg.locator('[data-part="browser-dialog-cancel"]').click();
    await expect(dlg).toHaveCount(0);
    await expect.poll(viewTitle).toBe('answer false');
    await expect.poll(viewShown).toBe(true);

    await go('/alert');
    await expect(dlg).toBeVisible({ timeout: 15_000 });
    await expect(dlg.locator('[data-part="browser-dialog-message"]')).toHaveText('Saved.\nAll good.');
    await expect(dlg.locator('[data-part="browser-dialog-cancel"]')).toHaveCount(0);
    // it takes focus and reads its message, so Escape answers it without a Tab first
    await expect(dlg.locator('[data-part="browser-dialog-ok"]')).toBeFocused();
    await expect(dlg).toHaveAccessibleDescription(/Saved\.\s+All good\./);
    await win.keyboard.press('Escape');
    await expect.poll(viewTitle).toBe('after alert');

    // answered over CDP, as the daemon does while one of the agent's tools runs, the panel lets it go
    const cdp = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    try {
      const view = cdp
        .contexts()
        .flatMap((c) => c.pages())
        .find((p) => p.url().includes(page));
      if (!view) throw new Error('no browser view over CDP');
      view.on('dialog', (d) => void setTimeout(() => d.accept().catch(() => {}), 1000));
      await go('/confirm');
      await expect(dlg).toBeVisible({ timeout: 15_000 });
      await expect(dlg).toHaveCount(0, { timeout: 10_000 });
      await expect.poll(viewTitle).toBe('answer true');
      await expect.poll(viewShown).toBe(true);
    } finally {
      await cdp.close();
    }
    expect(await app.evaluate(() => (globalThis as typeof globalThis & { boxes?: number }).boxes)).toBe(0);
  } finally {
    await app.close();
    site.close();
  }
});

test('desktop app: after a relaunch the browser tabs, the page shown and the session cookies are back', async () => {
  test.setTimeout(120_000);
  let logins = 0;
  const site = createServer((req, res) => {
    // only the first visit logs in, so a reloaded login tab cannot set the cookie again
    if (req.url === '/login' && logins++ === 0) res.setHeader('set-cookie', 'login=yes; Path=/; HttpOnly; SameSite=Lax');
    res.setHeader('content-type', 'text/html');
    res.end(`<title>${req.url}</title><p>cookie: ${req.headers.cookie ?? 'none'}</p>`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const address = site.address();
  const origin = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  type App = Awaited<ReturnType<typeof launch>>;
  const viewText = (app: App, path: string) =>
    app.evaluate(async ({ webContents }, u) => {
      const w = webContents.getAllWebContents().find((x) => x.getURL() === u);
      return w ? String(await w.executeJavaScript('document.body.innerText')) : null;
    }, `${origin}${path}`);
  const tabsFile = join(userData, 'browser-tabs.json');
  const cookiesFile = join(userData, 'browser-session-cookies.json');
  /** The panel as it comes back by itself: the window opens the session again and the panel was open. */
  const expectRestored = async (app: App, sid: string) => {
    const win = await app.firstWindow();
    const pane = win.locator('[data-part="browser-pane"][data-mode="desktop"]');
    await expect(pane).toBeVisible({ timeout: 20_000 });
    expect(await win.evaluate(() => location.hash)).toBe(`#/s/${sid}`);
    await expect(pane.locator('[data-part="browser-tab-select"]')).toHaveText(['/login', '/echo'], { timeout: 15_000 });
    await expect(pane.locator('[data-part="browser-tab"][data-active="true"]')).toHaveText('/echo');
    await expect(pane.locator('[data-part="browser-url"]')).toHaveValue(`${origin}/echo`);
    await expect.poll(() => viewText(app, '/echo'), { timeout: 15_000 }).toBe('cookie: login=yes');
    expect(existsSync(cookiesFile)).toBe(false);
    // the daemon has the restored tabs too, so Claude can work in them
    await expect
      .poll(() =>
        daemonRequest('browser.activate', { id: sid, tabId: 't1' }).then(
          () => true,
          () => false,
        ),
      )
      .toBe(true);
    await expect
      .poll(() =>
        daemonRequest('browser.activate', { id: sid, tabId: 't2' }).then(
          () => true,
          () => false,
        ),
      )
      .toBe(true);
  };

  let app = await launch(userData);
  let sid = '';
  try {
    const win = await app.firstWindow();
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible({ timeout: 20_000 });
    await win.evaluate(() => {
      location.hash = '#/new';
    });
    await win.locator('[data-part="ns-profile"]').click();
    await win.locator('[data-part="choice-row"][data-value="personal"]').click();
    await setFolder(win, e2eInfo().work);
    await win.locator('[data-part="ns-prompt"]').fill('restore tabs');
    await win.locator('[data-part="ns-submit"]').click();
    await expect(win.locator('[data-part="message-assistant"]').last()).toContainText('Echo: restore tabs');
    sid = (await win.evaluate(() => location.hash)).replace('#/s/', '');
    await win.locator('[data-part="browser-toggle"]').click();
    const pane = win.locator('[data-part="browser-pane"][data-mode="desktop"]');
    const url = pane.locator('[data-part="browser-url"]');
    await url.fill(`${origin}/login`);
    await url.press('Enter');
    await expect.poll(() => viewText(app, '/login')).toBe('cookie: none');
    await pane.locator('[data-part="browser-tab-new"]').click();
    await url.fill(`${origin}/echo`);
    await url.press('Enter');
    await expect.poll(() => viewText(app, '/echo')).toBe('cookie: login=yes');
    await expect(pane.locator('[data-part="browser-tab-select"]')).toHaveText(['/login', '/echo']);

    // the update path; relaunch is stubbed so no copy starts that this test does not hold
    await app.evaluate(({ app: a }) => {
      a.relaunch = () => {};
    });
    const closed = app.waitForEvent('close');
    await win.evaluate(() => (window as Window & { ezaiDesktop?: { relaunch?(): void } }).ezaiDesktop?.relaunch?.());
    await closed;
  } finally {
    await app.close().catch(() => {});
  }
  for (const f of [tabsFile, cookiesFile]) expect(statSync(f).mode & 0o777, f).toBe(0o600);

  try {
    app = await launch(userData);
    await expectRestored(app, sid);
  } finally {
    // a plain quit keeps them as well
    await app.close().catch(() => {});
  }
  expect(existsSync(cookiesFile)).toBe(true);

  try {
    app = await launch(userData);
    await expectRestored(app, sid);
    // a deleted session's tabs are forgotten
    await daemonRequest('sessions.delete', { id: sid });
    await expect.poll(() => sid in JSON.parse(readFileSync(tabsFile, 'utf8')).sessions, { timeout: 10_000 }).toBe(false);
  } finally {
    await app.close().catch(() => {});
    site.close();
  }
});

test('desktop app: a view held in a dialog or on a slow page does not keep the daemon from connecting', async () => {
  test.setTimeout(120_000);
  let slow = false;
  const site = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url !== '/confirm') return void res.end(`<title>${req.url}</title><p>plain</p>`);
    const body = '<title>confirm</title><script>document.title = "answer " + confirm("Still there?")</script>';
    // after the relaunch the page is still on its way when the daemon connects, and then holds a confirm
    setTimeout(() => res.end(body), slow ? 1_500 : 0);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const address = site.address();
  const origin = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const bound = (sid: string, tabId: string) =>
    daemonRequest('browser.activate', { id: sid, tabId }).then(
      () => true,
      () => false,
    );

  let app = await launch(userData);
  let sid = '';
  try {
    // this test's own hold on the app would dismiss every dialog itself
    app.context().on('dialog', () => {});
    const win = await app.firstWindow();
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible({ timeout: 20_000 });
    await win.evaluate(() => {
      location.hash = '#/new';
    });
    await win.locator('[data-part="ns-profile"]').click();
    await win.locator('[data-part="choice-row"][data-value="personal"]').click();
    await setFolder(win, e2eInfo().work);
    await win.locator('[data-part="ns-prompt"]').fill('held view');
    await win.locator('[data-part="ns-submit"]').click();
    await expect(win.locator('[data-part="message-assistant"]').last()).toContainText('Echo: held view');
    sid = (await win.evaluate(() => location.hash)).replace('#/s/', '');
    await win.locator('[data-part="browser-toggle"]').click();
    const pane = win.locator('[data-part="browser-pane"][data-mode="desktop"]');
    const url = pane.locator('[data-part="browser-url"]');
    await url.fill(`${origin}/plain`);
    await url.press('Enter');
    await expect(pane.locator('[data-part="browser-tab-select"]')).toHaveText(['/plain']);
    await pane.locator('[data-part="browser-tab-new"]').click();
    await url.fill(`${origin}/confirm`);
    await url.press('Enter');
    await pane.locator('[data-part="browser-dialog-cancel"]').click();
    await expect(pane.locator('[data-part="browser-tab-select"]')).toHaveText(['/plain', 'answer false']);
  } finally {
    await app.close().catch(() => {});
  }

  slow = true;
  try {
    app = await launch(userData);
    app.context().on('dialog', () => {});
    const win = await app.firstWindow();
    const pane = win.locator('[data-part="browser-pane"][data-mode="desktop"]');
    await expect(pane).toBeVisible({ timeout: 20_000 });
    const dlg = pane.locator('[data-part="browser-dialog"]');
    // the daemon connected and has the other tab, well within the time one try is given
    await expect.poll(() => bound(sid, 't1'), { timeout: 8_000 }).toBe(true);
    await expect(dlg).toBeVisible({ timeout: 15_000 });
    await expect(pane.locator('[data-part="browser-error"]')).toHaveText('');
    expect(await bound(sid, 't2')).toBe(false);
    // once answered, the view is bound as well
    await dlg.locator('[data-part="browser-dialog-ok"]').click();
    await expect.poll(() => bound(sid, 't2'), { timeout: 10_000 }).toBe(true);
    await expect(pane.locator('[data-part="browser-error"]')).toHaveText('');
    await expect(pane.locator('[data-part="browser-link"]')).toBeHidden();
  } finally {
    await app.close().catch(() => {});
    site.close();
  }
});

test('desktop app: signing in through Chrome brings the login of that site back, and nothing else', async () => {
  test.setTimeout(90_000);
  const site = createServer((req, res) => {
    // only a browser that is not this app gets in, as with a passkey
    const chrome = !String(req.headers['user-agent']).includes('Electron');
    if (req.url === '/' && chrome)
      res.setHeader('set-cookie', ['login=yes; Path=/; HttpOnly; SameSite=Lax', 'keep=1; Path=/; Max-Age=3600']);
    if (req.url === '/pixel') res.setHeader('set-cookie', 'tracker=1; Path=/');
    res.setHeader('content-type', 'text/html');
    const other = `http://localhost:${req.socket.localPort}/pixel`;
    res.end(`<title>site</title><p>cookie: ${req.headers.cookie ?? 'none'}</p>${req.url === '/' ? `<img src="${other}">` : ''}`);
  });
  await new Promise<void>((resolve) => site.listen(0, resolve));
  const address = site.address();
  const origin = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  process.env.EZAI_DESKTOP_CHROME = chromium.executablePath();
  const app = await launch(userData);
  const text = () =>
    app.evaluate(async ({ webContents }, u) => {
      const w = webContents.getAllWebContents().find((x) => x.getURL().startsWith(u));
      return w ? String(await w.executeJavaScript('document.body.innerText')) : null;
    }, origin);
  const names = () =>
    app.evaluate(async ({ session }) => (await session.fromPartition('persist:ezai-browser').cookies.get({})).map((c) => c.name).sort());
  try {
    const win = await app.firstWindow();
    await expect(win.locator('[data-part="sidebar"]')).toBeVisible({ timeout: 20_000 });
    await win.evaluate(() => {
      location.hash = '#/new';
    });
    await win.locator('[data-part="ns-profile"]').click();
    await win.locator('[data-part="choice-row"][data-value="personal"]').click();
    await setFolder(win, e2eInfo().work);
    await win.locator('[data-part="ns-prompt"]').fill('sign in');
    await win.locator('[data-part="ns-submit"]').click();
    await expect(win.locator('[data-part="message-assistant"]').last()).toContainText('Echo: sign in');
    await win.locator('[data-part="browser-toggle"]').click();
    const pane = win.locator('[data-part="browser-pane"][data-mode="desktop"]');
    await expect(pane.locator('[data-part="browser-login"]')).toBeDisabled();
    await pane.locator('[data-part="browser-url"]').fill(origin);
    await pane.locator('[data-part="browser-url"]').press('Enter');
    await expect.poll(text, { timeout: 15_000 }).toBe('cookie: none');
    const bar = pane.locator('[data-part="browser-login-bar"]');
    const visits = () => new Promise<void>((resolve) => site.once('request', () => resolve()));

    // dropped: the app is as it was
    let seen = visits();
    await pane.locator('[data-part="browser-login"]').click();
    await expect(bar).toBeVisible();
    await seen;
    await bar.locator('[data-part="browser-login-cancel"]').click();
    await expect(bar).toBeHidden({ timeout: 15_000 });
    expect(await names()).not.toContain('login');

    seen = visits();
    await pane.locator('[data-part="browser-login"]').click();
    await seen;
    await win.waitForTimeout(500);
    await bar.locator('[data-part="browser-login-done"]').click();
    await expect(bar).toBeHidden({ timeout: 15_000 });
    await expect.poll(text, { timeout: 15_000 }).toContain('login=yes');
    expect((await names()).filter((n) => n !== 'tracker')).toEqual(['keep', 'login']);
    await expect(pane.locator('[data-part="browser-login-error"]')).toHaveText('');
    // the pixel of the other site was loaded again by the view itself, not taken from Chrome: gone from there as well
    expect(existsSync(join(userData, 'login-chrome'))).toBe(true);
  } finally {
    delete process.env.EZAI_DESKTOP_CHROME;
    await app.close();
    await new Promise((resolve) => site.close(resolve));
  }
});
