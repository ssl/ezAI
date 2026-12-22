// Live dictation on the host in the composers. Chromium's fake microphone plays a tone and then silence, over and over;
// the daemon's scripted recogniser hears one sentence per tone.
import { expect, type Page, test } from '@playwright/test';
import { E2E_SPEECH_WAV, OLLAMA_STUB_URL } from './env.ts';
import { daemonRequest, login } from './helpers.ts';

test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${E2E_SPEECH_WAV}`],
  },
});

const live = (sentences: string[] | null) =>
  fetch(`${OLLAMA_STUB_URL}/__ctl`, { method: 'POST', body: JSON.stringify({ live: sentences }) });
const mic = (page: Page) => page.locator('[data-part="composer-voice"]');

test.afterEach(async () => {
  await live(null);
  await daemonRequest('voice.set', { language: '' });
});

test('the host writes along while you speak, a pause ends the sentence, and it goes on until it is stopped', async ({ page }) => {
  await live(['hello from the microphone', 'and a second sentence']);
  await login(page);
  await page.goto('/#/new');
  const prompt = page.locator('[data-part="ns-prompt"]');
  await prompt.fill('Note:');
  await expect(mic(page)).toHaveAttribute('data-route', 'live');
  await mic(page).click();
  await expect(mic(page)).toHaveAttribute('aria-pressed', 'true');
  // the words come in while the tone still plays
  await expect(prompt).toHaveValue(/^Note: hello( from)?$/);
  await expect(prompt).toHaveValue('Note: hello from the microphone');
  // it listens on: the next tone is the next sentence, after the first
  await expect(mic(page)).toHaveAttribute('data-state', 'listening');
  await expect(prompt).toHaveValue('Note: hello from the microphone and a second sentence', { timeout: 12_000 });
  await mic(page).click();
  await expect(mic(page)).toHaveAttribute('data-state', 'idle');
  await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');
});

test('Escape stops it and keeps what was heard; Settings offers it for this device', async ({ page }) => {
  await live(['keep these words']);
  await login(page);
  await page.goto('/#/settings');
  const voice = page.locator('[data-section="voice"]');
  await voice.locator('[data-part="voice-route"]').click();
  await expect(page.locator('[data-part="choice-menu"] [data-part="choice-row"]').nth(1)).toHaveText('Live dictation on the host');
  await page.keyboard.press('Escape');
  await expect(voice.locator('[data-part="voice-mute"]')).toBeVisible();

  await page.goto('/#/new');
  const prompt = page.locator('[data-part="ns-prompt"]');
  await mic(page).click();
  await expect(prompt).toHaveValue(/^keep/);
  await page.keyboard.press('Escape');
  await expect(mic(page)).toHaveAttribute('data-state', 'idle');
  const kept = await prompt.inputValue();
  expect(kept).toMatch(/^keep/);
  await page.waitForTimeout(600);
  await expect(prompt).toHaveValue(kept);
});

test('a host that cannot do it leaves the other routes', async ({ page }) => {
  await login(page);
  await page.goto('/#/new');
  await expect(mic(page)).not.toHaveAttribute('data-route', 'live');
});
