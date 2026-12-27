// Master: every session as a lane, the console of the master beside it, and the microphone that stays on. The master's
// "model" is the scripted runtime, which plans what it is told: a line is the plan it should carry out.
import { expect, type Page, test } from '@playwright/test';
import { E2E_SPEECH_WAV, OLLAMA_STUB_URL } from './env.ts';
import { daemonRequest, e2eInfo, login } from './helpers.ts';

test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${E2E_SPEECH_WAV}`],
  },
});

type Made = { id: string };
type Status = { settings: Record<string, unknown>; sessions: Array<{ id: string; title: string; status: string }> };
const live = (sentences: string[] | null) =>
  fetch(`${OLLAMA_STUB_URL}/__ctl`, { method: 'POST', body: JSON.stringify({ live: sentences }) });
const make = (title: string, prompt: string) =>
  daemonRequest('sessions.create', { kind: 'code', profileId: 'personal', cwd: e2eInfo().work, title, prompt }) as Promise<Made>;
const plan = (actions: object[], say = '') => JSON.stringify({ actions, say });
const lane = (page: Page, id: string) => page.locator(`[data-part="master-lane"][data-session="${id}"]`);
const entries = (page: Page) => page.locator('[data-part="master-entry"]');
/** The name the master's model has for a session: what waits comes first, then the newest. */
async function handle(id: string): Promise<string> {
  const st = (await daemonRequest('master.status')) as Status & { sessions: Array<{ updatedAt: string }> };
  const order = [...st.sessions].sort(
    (a, b) => Number(b.status === 'waiting_approval') - Number(a.status === 'waiting_approval') || b.updatedAt.localeCompare(a.updatedAt),
  );
  return `s${order.findIndex((s) => s.id === id) + 1}`;
}
const tell = async (page: Page, text: string) => {
  await page.locator('[data-part="master-input"]').fill(text);
  await page.locator('[data-part="master-input"]').press('Enter');
};

// what a session answers is told in a test of its own: the others look at one line at a time
test.beforeEach(async () => {
  await daemonRequest('master.set', { report: false });
});

test.afterEach(async () => {
  await live(null);
  await daemonRequest('master.set', {
    wake: false,
    wakeWord: 'master',
    followSec: 60,
    pauseMs: 800,
    speak: true,
    report: true,
    feed: false,
    confirm: 'risky',
    view: 'lanes',
    profileId: null,
  });
});

test('Master is the first screen of the menu: a lane per session, what waits for you first, answered from the lane', async ({ page }) => {
  await login(page);
  const idle = await make('quiet one', 'hello');
  const busy = await make('busy one', 'think [long] about this for a good while, slowly');
  const asks = await make('asking one', 'run [use Bash {"command":"git status"}]');
  await expect(page.locator('[data-part="nav-link"]').first()).toHaveAttribute('href', '#/master');
  await page.locator('[data-part="nav-link"]').first().click();
  await expect(page).toHaveURL(/#\/master$/);

  const lanes = page.locator('[data-part="master-lane"]');
  await expect(lanes.first()).toHaveAttribute('data-session', asks.id);
  await expect(lane(page, asks.id)).toHaveAttribute('data-status', 'wait');
  await expect(lane(page, asks.id).locator('[data-part="lane-status"]')).toHaveText('Waits for you');
  await expect(lane(page, asks.id).locator('[data-part="lane-turn"]')).toHaveText('Bashgit status');
  await expect(lane(page, busy.id)).toHaveAttribute('data-status', 'run');
  await expect(lane(page, idle.id)).toHaveAttribute('data-status', 'done');
  await expect(lane(page, idle.id).locator('[data-part="lane-meta"]')).toContainText('Personal');

  await lane(page, asks.id).locator('[data-part="lane-allow"]').click();
  await expect(lane(page, asks.id)).toHaveAttribute('data-status', 'done');
  await expect(lane(page, asks.id).locator('[data-part="lane-ask"]')).toHaveCount(0);

  // a lane opens its session, and Master is one click back
  await lane(page, busy.id).locator('[data-part="lane-title"]').click();
  await expect(page).toHaveURL(new RegExp(`#/s/${busy.id}$`));
  await page.locator('[data-part="nav-link"]').first().click();
  await expect(lane(page, busy.id)).toBeVisible();
  await daemonRequest('sessions.interrupt', { id: busy.id });
});

test('another view, chosen in the settings: every scene shows the sessions and answers from the plate', async ({ page }) => {
  await login(page);
  const steps = await make('with steps', 'plan [todo]');
  await page.goto('/#/master');
  await expect(lane(page, steps.id)).toBeVisible();
  const views = {
    metro: 'Metro',
    office: 'Office',
    base: 'Base',
    mountain: 'Mountain',
    space: 'Space',
    garden: 'Greenhouse',
    radar: 'Radar',
  };
  for (const [view, label] of Object.entries(views)) {
    await page.locator('[data-part="master-settings"]').click();
    await page.locator('[data-part="sheet"] [data-part="master-set-view"]').click();
    await page.getByRole('option', { name: label, exact: true }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);
    await expect(page.locator(`[data-part="master-scene"][data-scene="${view}"] [data-part="scene-world"] svg`)).toBeVisible();
    await expect(page.locator('[data-part="master-lanes"]')).toHaveCount(0);

    const asks = await make(`asks in ${view}`, 'run [use Bash {"command":"git status"}]');
    const plate = page.locator(`[data-part="scene-plate"][data-session="${asks.id}"]`);
    await expect(plate).toHaveAttribute('data-status', 'wait');
    await expect(plate.locator('[data-part="plate-doing"]')).toHaveText('Bashgit status');
    await plate.locator('[data-part="plate-allow"]').click();
    await expect(plate).toHaveAttribute('data-status', 'done');
    await expect(plate.locator('[data-part="plate-ask"]')).toHaveCount(0);
    await expect(page.locator(`[data-part="scene-plate"][data-session="${steps.id}"] [data-part="plate-steps"]`)).toHaveText('1/3');
  }
  // the choice outlives a reload, and a plate opens its session
  await page.reload();
  await expect(page.locator('[data-part="master-scene"]')).toHaveAttribute('data-scene', 'radar');
  await page.locator(`[data-part="scene-plate"][data-session="${steps.id}"] [data-part="plate-title"]`).click();
  await expect(page).toHaveURL(new RegExp(`#/s/${steps.id}$`));
  await page.goto('/#/master');
  await daemonRequest('master.set', { view: 'lanes' });
  await expect(lane(page, steps.id)).toBeVisible();
});

test('workers show under their session, and a task list as steps', async ({ page }) => {
  await login(page);
  await page.goto('/#/master');
  const worker = await make('with a worker', 'start [bg] [6s]');
  // the turn is over, its worker is not: the lane and the tab say so
  await expect(lane(page, worker.id)).toHaveAttribute('data-status', 'run');
  await expect(lane(page, worker.id).locator('[data-part="lane-status"]')).toHaveText('1 worker busy');
  const tab = page.locator(`[data-part="session-item"][data-session="${worker.id}"] [data-part="session-status"]`);
  await expect(tab).toHaveAttribute('data-status', 'workers');
  await expect(tab).toHaveAttribute('aria-label', '1 worker busy');
  const bar = lane(page, worker.id).locator('[data-part="lane-worker"]');
  await expect(bar).toHaveText('sleep 1.5 (fake)');
  await expect(bar).toHaveAttribute('data-status', 'completed', { timeout: 10_000 });
  await expect(lane(page, worker.id)).toHaveAttribute('data-status', 'done');
  await expect(tab).toHaveCount(0);
  const steps = await make('with steps', 'plan [todo]');
  await expect(lane(page, steps.id).locator('[data-part="lane-steps"]')).toHaveText('1/3');
  await expect(lane(page, steps.id).locator('[data-part="lane-steps"] i[data-on]')).toHaveCount(1);
});

test('a typed line: the master does it, and the log says what it heard and did', async ({ page }) => {
  await login(page);
  const s = await make('zaax', 'hello');
  await page.goto('/#/master');
  await expect(lane(page, s.id)).toHaveAttribute('data-status', 'done');
  await expect(page.locator('[data-part="master-account"]')).toHaveText('Personal, haiku');
  await tell(page, plan([{ do: 'send', session: await handle(s.id), message: 'run the tests' }], 'Told zaax.'));
  const entry = entries(page).last();
  await expect(entry).toHaveAttribute('data-state', 'done');
  await expect(entry.locator('[data-part="entry-action"]')).toHaveText('Sent to zaax');
  await expect(entry.locator('[data-part="entry-say"]')).toHaveText('Told zaax.');
  await expect(page.locator('[data-part="master-input"]')).toHaveValue('');

  // "open" shows the session to the device that asked
  await tell(page, plan([{ do: 'open', session: await handle(s.id) }]));
  await expect(page).toHaveURL(new RegExp(`#/s/${s.id}$`));
  // the log is still there after a reload
  await page.goto('/#/master');
  await page.reload();
  await expect(entries(page)).toHaveCount(2);
  await page.locator('[data-part="master-log-clear"]').click();
  await expect(entries(page)).toHaveCount(0);
  await expect(page.locator('[data-part="master-log-empty"]')).toBeVisible();
});

test('the master answers every line, out loud too, and tells what the session answered when it is done', async ({ page }) => {
  await daemonRequest('master.set', { report: true });
  await page.addInitScript(() => {
    const said: string[] = [];
    Object.assign(window, { __said: said });
    window.speechSynthesis.speak = (u: SpeechSynthesisUtterance) => {
      said.push(u.text);
      u.onend?.(new Event('end') as SpeechSynthesisEvent);
    };
  });
  await login(page);
  const s = await make('zaax', 'hello');
  await page.goto('/#/master');
  await expect(lane(page, s.id)).toHaveAttribute('data-status', 'done');
  // a plan without words of its own is still answered: with what was done
  await tell(page, plan([{ do: 'send', session: await handle(s.id), message: 'how far are you' }]));
  const told = entries(page).last();
  await expect(told.locator('[data-part="entry-action"]')).toHaveText('Report on zaax');
  await expect(told.locator('[data-part="entry-say"]')).toContainText('had the session "zaax" told: how far are you');
  await expect(told.locator('[data-part="entry-heard"]')).toHaveCount(0);
  const said = await page.evaluate(() => (window as unknown as { __said: string[] }).__said);
  expect(said[0]).toBe('Sent to zaax');
  expect(said[1]).toContain('had the session "zaax" told: how far are you');
});

test('with the feed on, what a session says comes by in the thread as a short line that opens the session', async ({ page }) => {
  await login(page);
  await page.goto('/#/master');
  await page.locator('[data-part="master-settings"]').click();
  await page.locator('[data-part="sheet"] [data-part="master-set-feed"]').click();
  await page.locator('[data-part="sheet-close"]').click();
  const s = await make('talker', 'step one is done, on to the next. And more words after that.');
  const line = page.locator('[data-part="master-entry"][data-feed]').last();
  await expect(line.locator('[data-part="entry-feed"] span')).toHaveText('Echo: step one is done, on to the next.');
  await expect(line.locator('a')).toHaveText('talker');
  await line.locator('a').click();
  await expect(page).toHaveURL(new RegExp(`#/s/${s.id}$`));
});

test('a risky approval is asked first: Yes approves, No leaves the session waiting', async ({ page }) => {
  await login(page);
  const s = await make('pusher', 'run [use Bash {"command":"git push origin main"}]');
  await page.goto('/#/master');
  await expect(lane(page, s.id)).toHaveAttribute('data-status', 'wait');
  await tell(page, plan([{ do: 'approve', session: await handle(s.id) }]));
  const entry = entries(page).last();
  await expect(entry).toHaveAttribute('data-state', 'confirm');
  await expect(entry.locator('[data-part="entry-ask"] p')).toHaveText('Approve Bash git push origin main in pusher?');
  await entry.locator('[data-part="entry-no"]').click();
  await expect(entry).toHaveAttribute('data-state', 'done');
  await expect(entry.locator('[data-part="entry-action"]')).toContainText('Not done');
  await expect(lane(page, s.id)).toHaveAttribute('data-status', 'wait');

  await tell(page, plan([{ do: 'approve', session: await handle(s.id) }]));
  await entries(page).last().locator('[data-part="entry-yes"]').click();
  await expect(entries(page).last().locator('[data-part="entry-action"]')).toHaveText('Approved in pusherBash git push origin main');
  await expect(lane(page, s.id)).toHaveAttribute('data-status', 'done');
});

test('the settings of the master are kept by the daemon', async ({ page }) => {
  await login(page);
  await page.goto('/#/master');
  await page.locator('[data-part="master-settings"]').click();
  const sheet = page.locator('[data-part="sheet"][data-sheet="master"]');
  await expect(sheet.locator('[data-part="master-set-wake"]')).not.toBeChecked();
  await sheet.locator('[data-part="master-set-wake"]').click();
  await sheet.locator('[data-part="master-set-speak"]').click();
  await sheet.locator('[data-part="master-set-report"]').click();
  await sheet.locator('[data-part="master-set-word"]').fill('jarvis');
  await sheet.locator('[data-part="master-set-word"]').press('Tab');
  await sheet.locator('[data-part="master-set-pause"]').click();
  await page.locator('[data-part="choice-menu"] [data-part="choice-row"][data-value="2000"]').click();
  await sheet.locator('[data-part="master-set-confirm"]').click();
  await page.locator('[data-part="choice-menu"] [data-part="choice-row"][data-value="always"]').click();
  await sheet.locator('[data-part="master-set-account"]').click();
  await page.locator('[data-part="choice-menu"] [data-part="choice-row"][data-value="personal"]').click();
  await sheet.locator('[data-part="master-set-model"]').fill('opus');
  await sheet.locator('[data-part="master-set-model"]').press('Tab');
  await expect(page.locator('[data-part="master-account"]')).toHaveText('Personal, opus');
  const st = (await daemonRequest('master.status')) as Status;
  expect(st.settings).toMatchObject({
    wake: true,
    speak: false,
    report: true,
    wakeWord: 'jarvis',
    pauseMs: 2000,
    confirm: 'always',
    profileId: 'personal',
    model: 'opus',
  });
});

test('the microphone stays on through the app: spoken after the wake word it is a line, anything else is not kept, and the answer is read out', async ({
  page,
}) => {
  // a session that waits is at work until someone answers it, so there is something to stop
  const s = await make('scan', 'run [use Bash {"command":"ls"}]');
  await daemonRequest('master.set', { speak: true, followSec: 0, wake: true });
  await live(['shall we get lunch', `master ${plan([{ do: 'stop', session: await handle(s.id) }], 'Stopped.')}`]);
  await page.addInitScript(() => {
    const said: string[] = [];
    Object.assign(window, { __said: said });
    window.speechSynthesis.speak = (u: SpeechSynthesisUtterance) => {
      said.push(u.text);
      u.onend?.(new Event('end') as SpeechSynthesisEvent);
    };
  });
  await login(page);
  await page.goto('/#/master');
  const mic = page.locator('[data-part="master-mic"]');
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-part="master-on"]')).toBeHidden();
  await mic.click();
  await expect(mic).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-part="master-mic-state"]')).toHaveText(/Listening|Hears you/);

  // the first sentence is not for the master: it shows while it is said, greyed once it is known, and is no line of the log
  const liveText = page.locator('[data-part="master-live"]');
  await expect(liveText).toHaveText(/^shall/);
  await expect(liveText).toHaveAttribute('data-heard', 'false');
  // and the one who said it is told why nothing happens
  await expect(page.locator('[data-part="master-reply"]')).toHaveText('Say "master" first');
  await expect(entries(page)).toHaveCount(0);

  // it listens on while another screen is open, and every screen says so
  await page.goto('/#/settings');
  await expect(page.locator('[data-part="master-on"]')).toBeVisible();
  await page.locator('[data-part="master-on"]').click();
  await expect(page).toHaveURL(/#\/master$/);
  await expect(mic).toHaveAttribute('aria-pressed', 'true');

  // the second sentence starts with the wake word
  const entry = entries(page).last();
  await expect(entry.locator('[data-part="entry-action"]')).toHaveText('Stopped scan', { timeout: 15_000 });
  await expect(entry.locator('[data-part="entry-say"]')).toHaveText('Stopped.');
  await expect(lane(page, s.id)).toHaveAttribute('data-status', 'done');
  expect(await page.evaluate(() => (window as unknown as { __said: string[] }).__said)).toEqual(['Stopped.']);

  await mic.click();
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-part="master-on"]')).toBeHidden();
});

test('without a wake word every sentence goes to the master, and one it finds no command in is answered too', async ({ page }) => {
  const s = await make('scan', 'run [use Bash {"command":"ls"}]');
  await live([plan([]), plan([{ do: 'stop', session: await handle(s.id) }], 'Stopped.')]);
  await login(page);
  await page.goto('/#/master');
  await page.locator('[data-part="master-mic"]').click();
  const reply = page.locator('[data-part="master-reply"]');
  await expect(reply).toHaveText('Not taken as something for the master');
  await expect(reply).toHaveAttribute('data-state', 'hint');
  await expect(entries(page)).toHaveCount(0);
  await expect(entries(page).last().locator('[data-part="entry-say"]')).toHaveText('Stopped.', { timeout: 15_000 });
  await expect(entries(page).last().locator('[data-part="entry-action"]')).toHaveText('Stopped scan');
  await expect(reply).toHaveText('');
  await page.locator('[data-part="master-mic"]').click();
});

test('on a phone the lanes stack and the microphone stays within reach', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  for (const n of [1, 2, 3, 4, 5, 6]) await make(`session ${n}`, 'hello');
  await page.goto('/#/master');
  await expect(page.locator('[data-part="master-lane"]').nth(5)).toBeAttached();
  await expect(page.locator('[data-part="master-axis"]')).toBeHidden();
  const mic = page.locator('[data-part="master-mic"]');
  await expect(mic).toBeInViewport();
  await page.locator('[data-part="master-logbox"]').scrollIntoViewIfNeeded();
  await expect(mic).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('on a large screen Master uses all of it, and a scene grows with it', async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 2400 });
  await login(page);
  await make('large one', 'hello');
  await page.goto('/#/master');
  await expect(page.locator('[data-part="master-lane"]').first()).toBeVisible();
  const right = async (part: string) =>
    page.locator(`[data-part="${part}"]`).evaluate((el) => window.innerWidth - el.getBoundingClientRect().right);
  expect(await right('master')).toBeLessThan(20);
  await daemonRequest('master.set', { view: 'metro' });
  const frame = page.locator('[data-part="scene-frame"]');
  await expect(page.locator('[data-part="scene-stage"]')).toHaveCSS('transform', /^matrix\(1\.[1-9]/);
  const sizes = await frame.evaluate((el) =>
    [el.getBoundingClientRect(), el.firstElementChild?.getBoundingClientRect()].map((r) => [
      Math.round(r?.width ?? 0),
      Math.round(r?.height ?? 0),
    ]),
  );
  expect(sizes[1]).toEqual(sizes[0]);
});
