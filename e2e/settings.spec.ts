import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { fakeTailscaleIn } from '../daemon/test/fakes/fake-tailscale.ts';
import { TAILSCALE_DIR } from './env.ts';
import { choose, daemonRequest, e2eInfo, login, setFolder } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('settings: profile editor saves env and rejects forbidden keys', async ({ page }) => {
  await page.goto('/#/accounts');
  const row = page.locator('[data-part="settings-profile"][data-profile="work"]');
  await row.locator('[data-part="profile-edit"]').click();
  const sheet = page.locator('[data-part="sheet"]');
  await sheet.locator('[data-part="profile-env"]').fill('HOME=/x');
  await sheet.locator('[data-part="profile-save"]').click();
  await expect(sheet.locator('[data-part="profile-editor-msg"]')).toContainText(/not allowed/);
  await sheet.locator('[data-part="profile-env"]').fill('MY_VAR=1');
  await sheet.locator('[data-part="profile-save"]').click();
  await expect(sheet.locator('[data-part="profile-editor-msg"]')).toHaveText(/Saved/);
  await expect(sheet.locator('[data-part="mcp-none"]')).toBeVisible();
});

test('settings: no default account anywhere, logging out asks first', async ({ page }) => {
  await page.goto('/#/settings');
  await expect(page.locator('[data-part="page"] [data-part="settings-default-profile"]')).toHaveCount(0);
  await page.locator('[data-part="logout"]').click();
  await expect(page.locator('[data-part="session-dialog"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-part="settings-theme"]')).toBeVisible();

  await page.goto('/#/accounts');
  await page.locator('[data-part="settings-profile"][data-profile="work"] [data-part="profile-edit"]').click();
  await expect(page.locator('[data-part="sheet"] [data-part="profile-label"]')).toBeVisible();
  await expect(page.locator('[data-part="sheet"] [data-part="settings-default-profile"]')).toHaveCount(0);
  await expect(page.locator('[data-part="sheet"] [data-part="profile-default-model"]')).toHaveCount(0);
});

test('settings: start at login, and the desktop app with it only while that is on', async ({ page }) => {
  await page.goto('/#/settings');
  const section = page.locator('[data-part="page-section"][data-section="startup"]');
  const login = section.locator('[data-part="startup-login"]');
  const desktop = section.locator('[data-part="startup-desktop"]');
  await expect(section.locator('[data-part="startup-state"]')).toHaveText('Not installed');
  await expect(login).not.toBeChecked();
  await expect(desktop).toBeDisabled();

  await login.click();
  await expect(section.locator('[data-part="startup-state"]')).toHaveText('Starts at login');
  await expect(desktop).toBeEnabled();
  await desktop.click();
  await expect(desktop).toBeChecked();

  await page.reload();
  await expect(login).toBeChecked();
  await expect(desktop).toBeChecked();
  await login.click();
  await expect(section.locator('[data-part="startup-state"]')).toHaveText('Not installed');
  await expect(desktop).toBeDisabled();
  await daemonRequest('startup.set', { openDesktop: false });
});

test('settings: folders are added, made the default and removed; a missing default is created from Settings', async ({ page }) => {
  const { work } = e2eInfo();
  const extra = join(work, 'e2e-folders');
  const gone = join(work, 'e2e-gone');
  mkdirSync(extra, { recursive: true });
  mkdirSync(gone, { recursive: true });
  try {
    await page.goto('/#/settings');
    const section = page.locator('[data-part="page-section"][data-section="folders"]');
    const rows = section.locator('[data-part="folder-row"]');
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('[data-part="folder-default"]')).toBeVisible();
    // the only folder cannot go
    await expect(rows.first().locator('[data-part="folder-remove"]')).toBeDisabled();

    await section.locator('[data-part="folder-input"]').fill('not/a/full/path');
    await section.locator('[data-part="folder-add"]').click();
    await expect(section.locator('[data-part="page-error"]')).toContainText('not a full path');
    await section.locator('[data-part="folder-input"]').fill(extra);
    await section.locator('[data-part="folder-input"]').press('Enter');
    await expect(rows).toHaveCount(2);
    await expect(section.locator('[data-part="folder-input"]')).toHaveValue('');
    await section.locator(`[data-part="folder-row"][data-path="${extra}"] [data-part="folder-make-default"]`).click();
    await expect(rows.first()).toHaveAttribute('data-path', extra);
    await section.locator(`[data-part="folder-row"][data-path="${extra}"] [data-part="folder-remove"]`).click();
    await expect(rows).toHaveCount(1);

    // a default folder that is gone: New says so and links here, where it can be made again
    await daemonRequest('folders.set', { roots: [gone, work] });
    rmSync(gone, { recursive: true });
    await page.goto('/#/new');
    await choose(page, 'ns-profile', 'personal');
    await setFolder(page, gone);
    await page.locator('[data-part="ns-prompt"]').fill('hi');
    await page.locator('[data-part="ns-submit"]').click();
    await expect(page.locator('[data-part="ns-error"]')).toContainText('does not exist');
    await page.locator('[data-part="ns-folders-link"]').click();
    const missing = section.locator(`[data-part="folder-row"][data-path="${gone}"]`);
    await expect(missing).toHaveAttribute('data-missing', 'true');
    await missing.locator('[data-part="folder-create"]').click();
    await expect(missing).toHaveAttribute('data-missing', 'false');
    expect(existsSync(gone)).toBe(true);
  } finally {
    await daemonRequest('folders.set', { roots: [work] });
    rmSync(extra, { recursive: true, force: true });
    rmSync(gone, { recursive: true, force: true });
  }
});

test('settings: a folder is chosen by walking to it, also outside the current ones', async ({ page }) => {
  const { work } = e2eInfo();
  // a parent of its own: the picker walks up into it, and a temp folder can hold more entries than the picker lists
  const parent = mkdtempSync(join(tmpdir(), 'ezai-e2e-pick-'));
  const outside = join(parent, 'outside');
  mkdirSync(join(outside, 'picked'), { recursive: true });
  try {
    await page.goto('/#/settings');
    const section = page.locator('[data-part="page-section"][data-section="folders"]');
    await section.locator('[data-part="folder-browse"]').click();
    const picker = page.locator('[data-part="folder-picker"]');
    await expect(picker).toBeVisible();
    await picker.locator('[data-part="cwd-input"]').fill(outside);
    await picker.locator('[data-part="cwd-up"]').click();
    await picker.locator(`[data-part="choice-row"][data-value="${realpathSync(outside)}"]`).click();
    await picker.locator(`[data-part="choice-row"][data-value="${join(realpathSync(outside), 'picked')}"]`).click();
    await picker.locator('[data-part="cwd-use"]').click();
    await expect(section.locator('[data-part="folder-row"]')).toHaveCount(2);
    await expect(section.locator(`[data-part="folder-row"][data-path="${join(realpathSync(outside), 'picked')}"]`)).toBeVisible();
  } finally {
    await daemonRequest('folders.set', { roots: [work] });
    rmSync(parent, { recursive: true, force: true });
  }
});

test('settings: phone access over Tailscale, Funnel after a confirm, the address copied and the sign-in code only on demand', async ({
  page,
}) => {
  const ts = fakeTailscaleIn(TAILSCALE_DIR);
  ts.set({ state: 'Running', funnelAllowed: false, config: {} });
  await page.goto('/#/settings');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => void Object.assign(window, { copiedText: text }) },
    });
  });
  const section = page.locator('[data-part="page-section"][data-section="phone"]');
  const state = section.locator('[data-part="phone-state"]');
  const mode = (m: string) => section.locator(`[data-part="remote-mode-option"][data-mode="${m}"]`);
  const qr = page.locator('dialog [data-part="phone-qr"]');
  const showQr = section.locator('[data-part="phone-qr-toggle"]');
  try {
    await expect(section.locator('h2')).toHaveText('Remote Tailscale access');
    await expect(state).toHaveText('Off');
    await expect(mode('off')).toHaveAttribute('aria-pressed', 'true');
    await expect(section.locator('[data-part="phone-url"]')).toHaveText('ezai-mac.tail1234.ts.net');
    await expect(showQr).toBeHidden();

    await mode('tailnet').click();
    await expect(state).toHaveText('On your tailnet');
    await expect(mode('tailnet')).toHaveAttribute('aria-pressed', 'true');
    await section.locator('[data-part="phone-copy"]').click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'copiedText'))).toBe('https://ezai-mac.tail1234.ts.net');

    // the code holds a one-time pairing code the daemon made, never the token: drawn only in its dialog, gone when that closes
    await expect(page.locator('[data-part="phone-qr"]')).toHaveCount(0);
    const codes: string[] = [];
    page.on('websocket', (ws) =>
      ws.on('framereceived', ({ payload }) => {
        const code = /"result":\{"code":"([\w-]+)"/.exec(String(payload))?.[1];
        if (code) codes.push(code);
      }),
    );
    await page.reload();
    await showQr.click();
    await expect(qr).toBeVisible();
    await expect(page.locator('[data-part="phone-qr-until"]')).toHaveText(/^Valid until /);
    expect(codes).toHaveLength(1);
    const drawn = await qr.locator('svg path').getAttribute('d');
    const expected = await page.evaluate(
      async ({ file, code }) => {
        const { qrMatrix } = await import(file);
        return qrMatrix(`https://ezai-mac.tail1234.ts.net/#pair=${code}`).flat().filter(Boolean).length;
      },
      { file: '/core/qr.js', code: codes[0] },
    );
    expect(drawn?.match(/M/g)?.length).toBe(expected);
    expect(e2eInfo().token.includes(codes[0] ?? '-')).toBe(false);
    await page.locator('[data-part="phone-qr-close"]').click();
    await expect(page.locator('[data-part="phone-qr"]')).toHaveCount(0);

    // Internet asks first; cancelled, nothing changes
    await mode('internet').click();
    await expect(page.locator('[data-part="dialog-confirm"]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(mode('tailnet')).toHaveAttribute('aria-pressed', 'true');
    expect(ts.calls().filter((c) => c.startsWith('funnel'))).toEqual([]);

    // a tailnet that does not allow it: the link to allow it, and the choice stays on the tailnet
    await mode('internet').click();
    await page.locator('[data-part="dialog-confirm"]').click();
    const allow = section.locator('[data-part="phone-link"]');
    await expect(allow).toHaveText('Allow Funnel');
    await expect(allow).toHaveAttribute('href', 'https://login.tailscale.com/f/funnel?node=nFAKE');
    await expect(mode('tailnet')).toHaveAttribute('aria-pressed', 'true');
    await expect(state).toHaveText('On your tailnet');

    ts.set({ funnelAllowed: true });
    await mode('internet').click();
    await page.locator('[data-part="dialog-confirm"]').click();
    await expect(state).toHaveText('On the internet');
    await expect(mode('internet')).toHaveAttribute('aria-pressed', 'true');
    await expect(allow).toBeHidden();

    await mode('off').click();
    await expect(state).toHaveText('Off');
    await expect(mode('off')).toHaveAttribute('aria-pressed', 'true');
    expect(ts.state().config.Web ?? {}).toEqual({});
  } finally {
    await daemonRequest('tailscale.set', { serve: false, funnel: false });
  }
});

test('settings: phone access when Tailscale is signed out links to its sign-in', async ({ page }) => {
  const ts = fakeTailscaleIn(TAILSCALE_DIR);
  ts.set({ state: 'NeedsLogin', authUrl: 'https://login.tailscale.com/a/fake0login', config: {} });
  try {
    await page.goto('/#/settings');
    const section = page.locator('[data-part="page-section"][data-section="phone"]');
    await expect(section.locator('[data-part="phone-state"]')).toHaveText('Signed out of Tailscale');
    await expect(section.locator('[data-part="phone-link"]')).toHaveAttribute('href', 'https://login.tailscale.com/a/fake0login');
    for (const m of ['off', 'tailnet', 'internet'])
      await expect(section.locator(`[data-part="remote-mode-option"][data-mode="${m}"]`)).toBeDisabled();
    await expect(section.locator('[data-part="phone-url"]')).toBeHidden();
  } finally {
    ts.set({ state: 'Running' });
  }
});
