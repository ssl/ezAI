// The microphone in the composers: which route it takes, and what each does with the text field. Speech recognition and the
// desktop bridge are stand-ins; the recording route uses Chromium's fake microphone and the daemon's fake whisper-cli.
import { expect, type Page, test } from '@playwright/test';
import { daemonRequest, login, startSession } from './helpers.ts';

// Chromium's fake microphone, granted without a prompt
test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });

type FakeRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  calls: string[];
  say(parts: string[], final?: boolean): void;
  fail(error: string): void;
};
type Voiced = Window & { __speech: FakeRecognition[]; __dictated: number; __stopped: number };

/** A SpeechRecognition that records what it is asked and says what the test tells it to. */
function fakeSpeech(page: Page) {
  return page.addInitScript(() => {
    const made: FakeRecognition[] = [];
    class Recognition extends EventTarget {
      lang = '';
      continuous = false;
      interimResults = false;
      calls: string[] = [];
      onresult: ((e: { results: ArrayLike<{ isFinal: boolean; length: number; 0: { transcript: string } }> }) => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      constructor() {
        super();
        made.push(this);
      }
      start() {
        this.calls.push('start');
      }
      stop() {
        this.calls.push('stop');
        setTimeout(() => this.onend?.(), 50);
      }
      abort() {
        this.calls.push('abort');
        setTimeout(() => this.onend?.(), 50);
      }
      say(parts: string[], final = false) {
        this.onresult?.({ results: parts.map((transcript) => ({ isFinal: final, length: 1, 0: { transcript } })) });
      }
      fail(error: string) {
        this.onerror?.({ error });
        setTimeout(() => this.onend?.(), 50);
      }
    }
    Object.assign(window, { __speech: made, webkitSpeechRecognition: Recognition, SpeechRecognition: undefined });
  });
}

const noSpeech = (page: Page) =>
  page.addInitScript(() => Object.assign(window, { webkitSpeechRecognition: undefined, SpeechRecognition: undefined }));

/** The desktop bridge, with or without the macOS dictation. */
const fakeDesktop = (page: Page, dictate: boolean) =>
  page.addInitScript((withDictate) => {
    Object.assign(window, {
      __dictated: 0,
      __stopped: 0,
      ezaiDesktop: {
        version: 1,
        window: null,
        ...(withDictate
          ? {
              dictate: async (stop?: boolean) => {
                (window as unknown as Voiced)[stop ? '__stopped' : '__dictated']++;
                return true;
              },
            }
          : {}),
        browser: {
          attach: async () => ({ active: 't', tabs: [], tabId: 't', targetId: 'x', cdpPort: 1 }),
          bounds: () => {},
          nav: async () => {},
          tabs: async () => ({ active: null, tabs: [] }),
          newTab: async () => 't',
          activate: async () => {},
          closeTab: async () => {},
          close: async () => {},
          keep: () => {},
          onTabs: () => () => {},
          onState: () => () => {},
        },
      },
    });
  }, dictate);

const recognizer = (page: Page) => ({
  say: (parts: string[], final = false) =>
    page.evaluate(([p, f]) => (window as unknown as Voiced).__speech.at(-1)?.say(p as string[], f as boolean), [parts, final] as const),
  fail: (error: string) => page.evaluate((e) => (window as unknown as Voiced).__speech.at(-1)?.fail(e), error),
  get: () =>
    page.evaluate(() => {
      const r = (window as unknown as Voiced).__speech.at(-1);
      return r ? { lang: r.lang, continuous: r.continuous, interimResults: r.interimResults, calls: r.calls } : null;
    }),
  count: () => page.evaluate(() => (window as unknown as Voiced).__speech.length),
});

const mic = (page: Page) => page.locator('[data-part="composer-voice"]');

test.describe('browser speech recognition', () => {
  test.beforeEach(async ({ page }) => {
    await fakeSpeech(page);
    await login(page);
  });

  test('interim and final words land at the caret, and a second click stops', async ({ page }) => {
    await page.goto('/#/new');
    const prompt = page.locator('[data-part="ns-prompt"]');
    await prompt.fill('start end');
    await prompt.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 5));
    await expect(mic(page)).toBeVisible();
    await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');
    await expect(mic(page)).toHaveAccessibleName('Dictate');
    await mic(page).click();
    await expect(mic(page)).toHaveAttribute('aria-pressed', 'true');
    await expect(mic(page)).toHaveAccessibleName('Stop dictation');
    const rec = recognizer(page);
    expect(await rec.get()).toEqual({ lang: 'en-US', continuous: true, interimResults: true, calls: ['start'] });
    await rec.say(['mid']);
    await expect(prompt).toHaveValue('start mid end');
    await rec.say(['middle', ' words'], true);
    await expect(prompt).toHaveValue('start middle words end');
    expect(await prompt.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe('start middle words'.length);
    await expect(page.locator('[data-part="ns-submit"]')).toBeEnabled();
    await mic(page).click();
    expect((await rec.get())?.calls).toEqual(['start', 'stop']);
    await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');
    await expect(mic(page)).toHaveAttribute('data-state', 'idle');
  });

  test('the recognizer listens in the language chosen for speech, whatever the language of the app', async ({ page }) => {
    await daemonRequest('voice.set', { language: 'nl' });
    try {
      await page.reload();
      await page.goto('/#/new');
      await mic(page).click();
      expect((await recognizer(page).get())?.lang).toBe('nl-NL');
      await expect(mic(page)).toHaveAccessibleName('Stop dictation');
    } finally {
      await daemonRequest('voice.set', { language: '' });
    }
  });

  test('Escape stops, and so does sending: what is heard after the send stays out of the field', async ({ page }) => {
    await startSession(page, 'hello');
    const ta = page.locator('[data-part="composer-input"]');
    await expect(page.locator('[data-part="md"]').last()).toContainText('Echo: hello', { timeout: 10_000 });
    const rec = recognizer(page);
    await mic(page).click();
    await page.keyboard.press('Escape');
    expect((await rec.get())?.calls).toEqual(['start', 'stop']);
    await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');

    await mic(page).click();
    expect(await rec.count()).toBe(2);
    await rec.say(['spoken message']);
    await expect(ta).toHaveValue('spoken message');
    await ta.press('Enter');
    await expect(page.locator('[data-part="message-user"]').last()).toContainText('spoken message');
    expect((await rec.get())?.calls).toEqual(['start', 'abort']);
    await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');
    await rec.say(['spoken message and more']);
    await expect(ta).toHaveValue('');
  });

  test('a refused microphone says so', async ({ page }) => {
    await page.goto('/#/new');
    await mic(page).click();
    await recognizer(page).fail('not-allowed');
    await expect(page.locator('[data-part="toast"]').filter({ hasText: 'Microphone access was denied' })).toBeVisible();
    await expect(mic(page)).toHaveAttribute('aria-pressed', 'false');
  });
});

test.describe('desktop app', () => {
  test('on macOS the button opens the system dictation in the focused field, never the web recognizer', async ({ page }) => {
    await fakeSpeech(page);
    await fakeDesktop(page, true);
    await login(page);
    await page.goto('/#/new');
    await expect(mic(page)).toBeVisible();
    await expect(mic(page)).not.toHaveAttribute('aria-pressed', /.*/);
    await mic(page).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as Voiced).__dictated)).toBe(1);
    await expect(page.locator('[data-part="ns-prompt"]')).toBeFocused();
    expect(await recognizer(page).count()).toBe(0);
  });

  test('leaving the field ends the dictation, once', async ({ page }) => {
    await fakeDesktop(page, true);
    await login(page);
    await page.goto('/#/new');
    const stopped = () => page.evaluate(() => (window as unknown as Voiced).__stopped);
    const prompt = page.locator('[data-part="ns-prompt"]');
    await prompt.focus();
    await prompt.blur();
    expect(await stopped()).toBe(0);
    await mic(page).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as Voiced).__dictated)).toBe(1);
    await prompt.blur();
    await expect.poll(stopped).toBe(1);
    await prompt.focus();
    await prompt.blur();
    expect(await stopped()).toBe(1);
  });

  test('without the dictation (another system, an older app) there is no button', async ({ page }) => {
    await fakeSpeech(page);
    await fakeDesktop(page, false);
    await login(page);
    await page.goto('/#/new');
    await expect(page.locator('[data-part="ns-prompt"]')).toBeVisible();
    await expect(mic(page)).toBeHidden();
  });
});

test.describe('recording, transcribed by the daemon', () => {
  test.afterEach(async () => {
    await daemonRequest('voice.set', { backend: null });
    await daemonRequest('voice.remove', { model: 'large-v3-turbo' });
  });

  test('without a recognizer and without speech to text set up there is no button', async ({ page }) => {
    await noSpeech(page);
    await login(page);
    await page.goto('/#/new');
    await expect(page.locator('[data-part="ns-prompt"]')).toBeVisible();
    await expect(mic(page)).toBeHidden();
  });

  test('without a microphone API there is no button, even with speech to text set up', async ({ page }) => {
    await daemonRequest('voice.set', { backend: 'api', profileId: 'router' });
    await noSpeech(page);
    await page.addInitScript(() => Object.defineProperty(navigator, 'mediaDevices', { value: undefined }));
    await login(page);
    await page.goto('/#/new');
    await expect(page.locator('[data-part="ns-prompt"]')).toBeVisible();
    await expect(mic(page)).toBeHidden();
  });

  test('Settings sets up the local model; the recording comes back as text at the caret', async ({ page }) => {
    await noSpeech(page);
    await login(page);
    await page.goto('/#/settings');
    const voice = page.locator('[data-section="voice"]');
    await expect(voice.locator('[data-part="voice-state"]')).toHaveText('Off');
    await voice.locator('[data-part="voice-backend"]').click();
    await page.locator('[data-part="choice-menu"] [data-part="choice-row"][data-value="local"]').click();
    await expect(voice.locator('[data-part="voice-state"]')).toHaveText('Not ready');
    await expect(voice.locator('[data-part="voice-missing"]')).toHaveText('Installed');
    await expect(voice.locator('[data-part="voice-model"]')).toContainText('Large v3 Turbo, 768 KB: best balance, recommended');
    await voice.locator('[data-part="voice-model-action"]').click();
    await expect(voice.locator('[data-part="voice-model-action"]')).toHaveText('Remove');
    await expect(voice.locator('[data-part="voice-state"]')).toHaveText('Ready');

    await page.goto('/#/new');
    const prompt = page.locator('[data-part="ns-prompt"]');
    await prompt.fill('Note:');
    await expect(mic(page)).toBeVisible();
    await mic(page).click();
    await expect(mic(page)).toHaveAttribute('aria-pressed', 'true');
    await expect(mic(page)).toHaveAttribute('data-state', 'listening');
    await page.waitForTimeout(1200); // a second of the fake microphone, so there is audio to send
    await mic(page).click();
    await expect(mic(page)).toHaveAttribute('data-state', 'transcribing');
    await expect(mic(page)).toHaveAttribute('aria-busy', 'true');
    await expect(prompt).toHaveValue('Note: hello from whisper');
    await expect(mic(page)).toHaveAttribute('data-state', 'idle');
  });

  test('Settings picks the way for this device only, and whether other sound goes down while it records', async ({ page }) => {
    await daemonRequest('voice.set', { backend: 'api', profileId: 'router' });
    await fakeSpeech(page);
    await page.addInitScript(() => {
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const asked: unknown[] = [];
      Object.assign(window, { __mic: asked });
      navigator.mediaDevices.getUserMedia = (c) => {
        asked.push(c);
        return real(c);
      };
    });
    await login(page);
    await page.goto('/#/new');
    await expect(mic(page)).toHaveAttribute('data-route', 'speech');

    await page.goto('/#/settings');
    const voice = page.locator('[data-section="voice"]');
    await expect(voice.locator('[data-part="voice-route"]')).toHaveText('Automatic');
    await voice.locator('[data-part="voice-route"]').click();
    const rows = page.locator('[data-part="choice-menu"] [data-part="choice-row"]');
    await expect(rows).toHaveText(['Automatic', 'Browser speech recognition', 'Whisper on the host']);
    await rows.filter({ hasText: 'Whisper on the host' }).click();
    await expect(voice.locator('[data-part="voice-mute"]')).not.toBeChecked();

    await page.goto('/#/new');
    await expect(mic(page)).toHaveAttribute('data-route', 'record');
    await mic(page).click();
    await expect(mic(page)).toHaveAttribute('data-state', 'listening');
    await mic(page).click();
    const asked = () => page.evaluate(() => (window as unknown as { __mic: MediaStreamConstraints[] }).__mic);
    expect((await asked())[0]).toEqual({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });

    await page.goto('/#/settings');
    await voice.locator('[data-part="voice-mute"]').check();
    await page.goto('/#/new');
    await mic(page).click();
    await expect(mic(page)).toHaveAttribute('data-state', 'listening');
    await mic(page).click();
    await expect.poll(async () => (await asked())[1]).toEqual({ audio: true });
    expect(await page.evaluate(() => localStorage.getItem('ezai.voice'))).toBe('{"route":"record","mute":true}');
  });

  test('Settings: an API account on the OpenAI protocol, with the default model as placeholder', async ({ page }) => {
    await login(page);
    await page.goto('/#/settings');
    const voice = page.locator('[data-section="voice"]');
    await voice.locator('[data-part="voice-backend"]').click();
    await page.locator('[data-part="choice-menu"] [data-part="choice-row"][data-value="api"]').click();
    await expect(voice.locator('[data-part="voice-account"]')).toContainText('Router');
    await expect(voice.locator('[data-part="voice-state"]')).toHaveText('Ready');
    await expect(voice.locator('[data-part="voice-api-model"]')).toHaveAttribute('placeholder', 'whisper-1');
    await expect(voice.locator('[data-part="voice-model"]')).toBeHidden();
  });
});
