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
