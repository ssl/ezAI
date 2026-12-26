import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { E2E_DIR } from './env.ts';
import { choose, dropSocket, e2eInfo, holdRequests, hookSockets, login, releaseRequests, setFolder, startSession } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

const chips = (page: Page) => page.locator('[data-part="composer-attachment"]');
const sessionId = (page: Page) => decodeURIComponent(page.url().split('#/s/')[1] ?? '');
const attachmentsOf = (sid: string) => join(E2E_DIR, 'home', 'attachments', sid);
const text = (name: string, body: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(body) });

test('the + button takes any file: a chip shows and goes, the message carries the path, and history keeps it', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await setFolder(page, e2eInfo().work);
  await expect(page.locator('[data-part="composer-file"]')).not.toHaveAttribute('accept');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-part="composer-attach"]').click();
  await (await chooser).setFiles([
    { name: 'spec.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake') },
    text('notes.txt', 'hello notes'),
  ]);
  await expect(chips(page)).toHaveCount(2);
  await expect(chips(page).first()).toContainText('spec.pdf');
  await expect(chips(page).first()).toContainText('13 B');
  await chips(page).first().getByRole('button', { name: 'Delete: spec.pdf' }).click();
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page)).toContainText('notes.txt');
  await page.locator('[data-part="ns-prompt"]').fill('summarize');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);

  const path = join(attachmentsOf(sessionId(page)), 'notes.txt');
  await expect(page.locator('[data-part="message-user"] [data-part="message-file"]')).toHaveText(['notes.txt11 B']);
  await expect(page.locator('[data-part="md"]').last()).toHaveText(`Echo: summarize Attached files: ${path}`, { timeout: 10_000 });
  expect(readFileSync(path, 'utf8')).toBe('hello notes');

  await page.reload();
  const file = page.locator('[data-part="message-user"] [data-part="message-file"]');
  await expect(file).toHaveText(['notes.txt11 B']);
  await expect(file).toHaveAttribute('title', path);
});

test('a file dropped into a session composer goes with the next message', async ({ page }) => {
  await startSession(page, 'hello');
  await expect(page.locator('[data-part="composer-send"]')).toHaveAttribute('data-mode', 'send', { timeout: 10_000 });
  const box = page.locator('[data-part="composer-box"]');
  const dt = await page.evaluateHandle(() => {
    const d = new DataTransfer();
    d.items.add(new File(['a,b\n1,2\n'], 'table.csv', { type: 'text/csv' }));
    return d;
  });
  await box.dispatchEvent('drop', { dataTransfer: dt });
  await expect(chips(page)).toHaveText(['table.csv8 B×']);
  await page.locator('[data-part="composer-send"]').click();
  await expect(chips(page)).toHaveCount(0);
  const path = join(attachmentsOf(sessionId(page)), 'table.csv');
  await expect(page.locator('[data-part="md"]').last()).toHaveText(`Echo: Attached files: ${path}`, { timeout: 10_000 });
  expect(readFileSync(path, 'utf8')).toBe('a,b\n1,2\n');
});

test('a file over the limit is not added, and the field says so', async ({ page }) => {
  await page.goto('/#/new');
  await page
    .locator('[data-part="composer-file"]')
    .setInputFiles([{ name: 'huge.zip', mimeType: 'application/zip', buffer: Buffer.alloc(25 * 1024 * 1024 + 1) }, text('ok.txt', 'ok')]);
  await expect(page.locator('[data-part="composer-images-warning"]')).toHaveText('Not added, larger than 25 MB: huge.zip.');
  await expect(chips(page)).toHaveText(['ok.txt2 B×']);
});

test('a chat takes the text of a text file; another file stays behind with a warning', async ({ page }) => {
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'router');
  await page.locator('[data-part="ns-kind-option"][data-kind="chat"]').click();
  await page
    .locator('[data-part="composer-file"]')
    .setInputFiles([
      text('notes.txt', 'the notes say hi'),
      { name: 'data.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 1, 2]) },
    ]);
  await expect(chips(page)).toHaveCount(2);
  await expect(chips(page).nth(1)).toHaveAttribute('data-refused', 'true');
  await expect(page.locator('[data-part="composer-images-warning"]')).toHaveText(
    'A chat reads text files up to 100 KB only, so these are not sent along: data.bin.',
  );
  await page.locator('[data-part="ns-prompt"]').fill('what do they say');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.locator('[data-part="message-user"] [data-part="message-file"]')).toHaveText(['notes.txt16 B']);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('the notes say hi', { timeout: 10_000 });
});

test('a send that fails puts the text and the files back in the field; the next try sends them', async ({ page }) => {
  await startSession(page, 'hello');
  await expect(page.locator('[data-part="composer-send"]')).toHaveAttribute('data-mode', 'send', { timeout: 10_000 });
  await hookSockets(page);
  await page.locator('[data-part="composer-file"]').setInputFiles([text('retry.txt', 'again')]);
  await page.locator('[data-part="composer-input"]').fill('with a file');
  await holdRequests(page, '"sessions.send"');
  await page.locator('[data-part="composer-send"]').click();
  await expect(chips(page)).toHaveCount(0);
  await dropSocket(page);
  await expect(chips(page)).toHaveText(['retry.txt5 B×']);
  await expect(page.locator('[data-part="composer-input"]')).toHaveValue('with a file');
  await holdRequests(page, '');
  await page.locator('[data-part="composer-send"]').click();
  await expect(chips(page)).toHaveCount(0);
  const path = join(attachmentsOf(sessionId(page)), 'retry.txt');
  await expect(page.locator('[data-part="md"]').last()).toHaveText(`Echo: with a file Attached files: ${path}`, { timeout: 10_000 });
  expect(readFileSync(path, 'utf8')).toBe('again');
});

test('Start pressed before the models of the account are in waits for them', async ({ page }) => {
  await hookSockets(page);
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'personal');
  await holdRequests(page, '"profiles.models"');
  await choose(page, 'ns-profile', 'router');
  await page.locator('[data-part="ns-kind-option"][data-kind="chat"]').click();
  await page.locator('[data-part="ns-prompt"]').fill('early');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page.locator('[data-part="ns-submit"]')).toBeDisabled();
  await releaseRequests(page);
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.locator('[data-part="md"]').last()).toHaveText('Echo: early', { timeout: 10_000 });
});
