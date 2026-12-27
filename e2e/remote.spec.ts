// The app on a phone over a private network: an HTTPS proxy with a name of its own in front of the daemon, as `tailscale serve` sets it up.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type Server } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { devices, expect, test } from '@playwright/test';
import { E2E_PORT, E2E_URL, PHONE_ORIGIN, PHONE_PORT } from './env.ts';
import { daemonRequest, e2eInfo, login, startSession } from './helpers.ts';

let proxy: Server;
let certDir: string;

test.beforeAll(async () => {
  certDir = mkdtempSync(join(tmpdir(), 'ezai-e2e-cert-'));
  const [key, cert] = [join(certDir, 'key.pem'), join(certDir, 'cert.pem')];
  const args = [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    key,
    '-out',
    cert,
    '-days',
    '1',
    '-subj',
    '/CN=ezai-phone.test',
  ];
  execFileSync('openssl', args, { stdio: 'ignore' });
  // forwards requests and WebSocket upgrades to the daemon on loopback and keeps the Host header, as tailscale serve does
  proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const upstream = request({ host: '127.0.0.1', port: E2E_PORT, path: req.url, method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    req.pipe(upstream);
  });
  proxy.on('upgrade', (req, socket, head) => {
    const upstream = connect(E2E_PORT, '127.0.0.1', () => {
      const headers = Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`);
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(PHONE_PORT, '127.0.0.1', resolve));
});

test.afterAll(async () => {
  proxy.closeAllConnections();
  await new Promise((resolve) => proxy.close(resolve));
  rmSync(certDir, { recursive: true, force: true });
});

const { defaultBrowserType: _, ...phone } = devices['iPhone 13'];
test.use({
  ...phone,
  baseURL: PHONE_ORIGIN,
  ignoreHTTPSErrors: true,
  launchOptions: { args: ['--host-resolver-rules=MAP ezai-phone.test 127.0.0.1'] },
});

test('on a phone over a private network, the app signs in, runs a session and gets its answer', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`/#token=${e2eInfo().token}`);
  await expect(page.locator('[data-part="app"]')).toBeVisible();
  await startSession(page, 'hello from the phone');
  await expect(page.getByText('Echo: hello from the phone')).toBeVisible();
  expect(page.url().startsWith(PHONE_ORIGIN)).toBe(true);
  expect(errors).toEqual([]);
});

test('a phone signs in with a one-time code, keeps a device token of its own, and is signed out when Settings removes it', async ({
  page,
  browser,
}) => {
  const { code } = (await daemonRequest('devices.pair')) as { code: string };
  await page.goto(`/#pair=${code}`);
  await expect(page.locator('[data-part="app"]')).toBeVisible();
  expect(page.url()).not.toContain(code);
  const stored = await page.evaluate(() => localStorage.getItem('ezai:token'));
  expect(stored).toMatch(/^ezd_/);
  expect(stored).not.toBe(e2eInfo().token);

  // the computer lists it and removes it
  const desk = await browser.newContext({ baseURL: E2E_URL, isMobile: false, hasTouch: false, viewport: { width: 1280, height: 800 } });
  try {
    const settings = await desk.newPage();
    await login(settings);
    await settings.goto('/#/settings');
    const row = settings.locator('[data-part="device-row"]');
    await expect(row).toHaveCount(1);
    await expect(row.locator('[data-part="device-name"]')).toHaveText('iPhone Safari');
    await expect(row.locator('[data-part="device-seen"]')).toHaveText(/^Seen /);
    await expect(row.locator('[data-part="device-this"]')).toHaveCount(0);
    await row.locator('[data-part="device-remove"]').click();
    await expect(settings.locator('[data-part="device-none"]')).toHaveText('None');
  } finally {
    await desk.close();
  }
  await page.reload();
  await expect(page.locator('[data-part="login"]')).toBeVisible();

  // a code works once
  await page.goto(`/#pair=${code}`);
  await page.reload();
  await expect(page.locator('[data-part="login-error"]')).toHaveText('This sign-in code expired or was used.');
});

test('a file that does not arrive once: the page says it is there and starts by itself', async ({ page }) => {
  let missed = 0;
  await page.route('**/core/sheet.js', (route) => (missed++ ? route.continue() : route.abort()));
  await page.goto(`/#token=${e2eInfo().token}`, { waitUntil: 'commit' });
  await expect(page.locator('[data-part="splash"], [data-part="app"]').first()).toBeVisible();
  await expect(page.locator('[data-part="app"]')).toBeVisible({ timeout: 15_000 });
  expect(missed).toBeGreaterThan(1);
});

test('a file that never arrives ends in a message with a way to try again, not in a black page', async ({ page }) => {
  test.setTimeout(60_000);
  let gone = true;
  await page.route('**/core/sheet.js', (route) => (gone ? route.abort() : route.continue()));
  await page.goto(`/#token=${e2eInfo().token}`, { waitUntil: 'commit' });
  await expect(page.locator('[data-part="splash-text"]')).toHaveText('ezAI could not start.', { timeout: 30_000 });
  gone = false;
  await page.locator('[data-part="splash-retry"]').click();
  await expect(page.locator('[data-part="app"]')).toBeVisible();
});

test('a connection that hangs or drops while the app starts is made again, and the phone stays signed in', async ({ page }) => {
  await page.goto(`/#token=${e2eInfo().token}`);
  await expect(page.locator('[data-part="app"]')).toBeVisible();
  let n = 0;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    n++;
    // the first never answers, the second is refused
    if (n === 2) ws.close({ code: 1011 });
    else if (n > 2) ws.connectToServer();
  });
  await page.goto('/', { waitUntil: 'commit' });
  await expect(page.locator('[data-part="splash-text"]')).toHaveText(/ezAI cannot be reached/, { timeout: 15_000 });
  await expect(page.locator('[data-part="app"]')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-part="login"]')).toHaveCount(0);
});

test('a phone may keep every file of the app: their address changes with the version', async ({ page }) => {
  await page.goto(`/#token=${e2eInfo().token}`);
  await expect(page.locator('[data-part="app"]')).toBeVisible();
  const modules: string[] = [];
  page.on('response', (r) => {
    if (/\/v\/[0-9a-f]{12}\//.test(r.url())) modules.push(r.headers()['cache-control'] ?? '');
  });
  await page.reload();
  await expect(page.locator('[data-part="app"]')).toBeVisible();
  expect(modules.length).toBeGreaterThan(60);
  expect(modules.every((c) => c.includes('immutable'))).toBe(true);
});
