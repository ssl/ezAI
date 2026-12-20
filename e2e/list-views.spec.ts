// The list views against a scripted client inside the real page: slow, failing and out-of-order answers on demand.
import { expect, type Page, test } from '@playwright/test';
import { login } from './helpers.ts';

/** One answer of the scripted client: a value, an error, or a request that waits for `release`. */
type Reply = { value?: unknown; error?: string; code?: string; hold?: boolean };
type Call = { op: string; params: unknown };
type Lab = {
  calls: Call[];
  replies: Record<string, Reply[]>;
  held: Record<string, ((reply: Reply) => void)[]>;
  listeners: Record<string, ((data: unknown) => void)[]>;
  ctx: { client: unknown; state: unknown };
  outlet: HTMLElement;
};
type LabWindow = Window & { lab: Lab };
type View = (params: object, outlet: HTMLElement, ctx: unknown) => () => void;

const PROFILES = [
  { id: 'personal', label: 'Personal', type: 'claude', color: 1, hasSecret: true, images: true },
  { id: 'work', label: 'Work', type: 'chatgpt', color: 2, hasSecret: true, images: true },
];

/** Hides the app and puts an empty outlet with a scripted client in its place. Each op answers from its list; the last answer repeats. */
async function lab(page: Page, replies: Record<string, Reply[]> = {}, profiles: object[] = PROFILES) {
  await page.evaluate(
    ({ replies, profiles }) => {
      const outlet = document.createElement('div');
      outlet.id = 'lab';
      Object.assign(outlet.style, { position: 'fixed', inset: '0', overflow: 'auto', background: 'var(--ez-bg)' });
      const app = document.querySelector<HTMLElement>('[data-part="app"]');
      if (app) app.style.display = 'none';
      document.body.append(outlet);
      const settle = (reply: Reply) =>
        reply.error === undefined
          ? Promise.resolve(reply.value)
          : Promise.reject(Object.assign(new Error(reply.error), { code: reply.code }));
      let state = { profiles, sessions: [], settings: {}, update: null, updating: false };
      const subscribers = new Set<(s: object) => void>();
      const lab: Lab = {
        calls: [],
        replies,
        held: {},
        listeners: {},
        outlet,
        ctx: {
          client: {
            scopes: ['admin', 'write', 'read'],
            request(op: string, params: unknown) {
              lab.calls.push({ op, params });
              const list = lab.replies[op] ?? [];
              const reply = (list.length > 1 ? list.shift() : list[0]) ?? { value: [] };
              if (!reply.hold) return settle(reply);
              return new Promise((resolve) => {
                lab.held[op] ??= [];
                lab.held[op].push((late) => resolve(settle(late)));
              });
            },
            on(ev: string, fn: (data: unknown) => void) {
              lab.listeners[ev] ??= [];
              lab.listeners[ev].push(fn);
              return () => {
                lab.listeners[ev] = (lab.listeners[ev] ?? []).filter((x) => x !== fn);
              };
            },
          },
          state: {
            get: () => state,
            set(patch: object) {
              state = { ...state, ...patch };
              for (const fn of subscribers) fn(state);
            },
            subscribe(fn: (s: object) => void) {
              subscribers.add(fn);
              return () => subscribers.delete(fn);
            },
          },
        },
      };
      Object.assign(lab.ctx, { setHeader: (_title: string, ...nodes: Node[]) => outlet.prepend(...nodes.filter(Boolean)) });
      Object.assign(window, { lab });
    },
    { replies, profiles },
  );
}
/** Mounts a view of the app in the outlet. */
const mount = (page: Page, file: string, name: string) =>
  page.evaluate(
    async ({ file, name }) => {
      const { lab } = window as unknown as LabWindow;
      const view: View = (await import(file))[name];
      view({}, lab.outlet, lab.ctx);
    },
    { file, name },
  );
/** Mounts a view and keeps what closes it in `lab.dispose`, as leaving the page would call it. */
const mountKeep = (page: Page, file: string, name: string) =>
  page.evaluate(
    async ({ file, name }) => {
      const { lab } = window as unknown as LabWindow;
      const view: View = (await import(file))[name];
      Object.assign(lab, { dispose: view({}, lab.outlet, lab.ctx) });
    },
    { file, name },
  );
const leave = (page: Page) => page.evaluate(() => (window as unknown as { lab: { dispose: () => void } }).lab.dispose());
/**
 * Answers the oldest waiting request for `op`. Like `emit` it resolves after the next task in the page, when every promise
 * the answer set off has settled, so a check right after it sees what the page made of it.
 */
const release = (page: Page, op: string, reply: Reply) =>
  page.evaluate(
    async ({ op, reply }) => {
      (window as unknown as LabWindow).lab.held[op]?.shift()?.(reply);
      await new Promise((r) => setTimeout(r, 0));
    },
    { op, reply },
  );
const emit = (page: Page, ev: string, data: unknown = {}) =>
  page.evaluate(
    async ({ ev, data }) => {
      for (const fn of (window as unknown as LabWindow).lab.listeners[ev] ?? []) fn(data);
      await new Promise((r) => setTimeout(r, 0));
    },
    { ev, data },
  );
/** Sets what `op` answers from here on. */
const script = (page: Page, op: string, replies: Reply[]) =>
  page.evaluate(
    ({ op, replies }) => {
      (window as unknown as LabWindow).lab.replies[op] = replies;
    },
    { op, replies },
  );
const calls = (page: Page, op: string) =>
  page.evaluate((op) => (window as unknown as LabWindow).lab.calls.filter((c) => c.op === op).map((c) => c.params), op);
const focused = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    const row = el?.closest<HTMLElement>('[data-agent], [data-routine], [data-model], [data-profile]')?.dataset ?? {};
    return `${el?.dataset.part ?? el?.tagName} ${row.agent ?? row.routine ?? row.model ?? row.profile ?? ''}`;
  });
const part = (page: Page, name: string) => page.locator(`#lab [data-part="${name}"]`);

const AGENT = { id: 'a1', name: 'Scout', role: '', instructions: '', profileId: 'personal', model: '', status: 'idle', paused: false };
const AGENT2 = { ...AGENT, id: 'a2', name: 'Ranger' };
const JOB = { id: 'j1', agentId: 'a1', title: 'Tidy up', description: '', status: 'review', result: 'done it' };
const ROUTINE = { id: 'r1', name: 'Morning', cron: '0 8 * * *', profileId: 'personal', prompt: 'Summarise', enabled: true };
const TASK = { id: 't1', routineId: 'r1', status: 'done', startedAt: '2026-12-07T08:00:00Z' };
const MODEL = { name: 'stub-a:1b', size: 1_000_000_000 };
const HARDWARE = { platform: 'darwin', arch: 'arm64', memory: 1, unified: true, gpus: [], fast: 1, max: 1, diskFree: null };
/** The models page asks for the store's catalog too: an empty one. */
const CATALOG = { 'models.catalog': [{ value: { models: [], picks: {}, hardware: HARDWARE, local: true, source: 'live', checked: '' } }] };

test.beforeEach(async ({ page }) => {
  await login(page);
});

test.describe('agents', () => {
  test('nothing says "no agents" before the daemon has answered, and a failed load clears once a later one works', async ({ page }) => {
    await lab(page, { 'agents.list': [{ hold: true }, { error: 'daemon is away' }, { value: [AGENT] }] });
    await mount(page, '/components/agents.js', 'agentsView');
    await expect(part(page, 'agents-list')).toContainText('Loading');
    await expect(part(page, 'page-empty')).toHaveCount(0);
    await release(page, 'agents.list', { value: [] });
    await expect(part(page, 'page-empty')).toBeVisible();

    await emit(page, 'reconnected');
    await expect(part(page, 'page-error')).toHaveText('daemon is away');
    await emit(page, 'reconnected');
    await expect(part(page, 'agent')).toHaveCount(1);
    await expect(part(page, 'page-error')).toHaveText('');
  });

  test('an answer that arrives late does not overwrite a newer one', async ({ page }) => {
    await lab(page, { 'agents.list': [{ hold: true }, { value: [AGENT, AGENT2] }] });
    await mount(page, '/components/agents.js', 'agentsView');
    await emit(page, 'reconnected');
    await expect(part(page, 'agent')).toHaveCount(2);
    await release(page, 'agents.list', { value: [AGENT] });
    await expect(part(page, 'agent')).toHaveCount(2);
  });

  test('a second Enter while the job is being given does not give it twice', async ({ page }) => {
    await lab(page, { 'agents.list': [{ value: [AGENT] }], 'agents.jobCreate': [{ hold: true }] });
    await mount(page, '/components/agents.js', 'agentsView');
    await part(page, 'agent-job-new').click();
    await part(page, 'job-title').fill('Tidy up');
    await part(page, 'job-title').press('Enter');
    await part(page, 'job-title').press('Enter');
    expect(await calls(page, 'agents.jobCreate')).toHaveLength(1);
    await expect(part(page, 'job-create')).toBeDisabled();
    await release(page, 'agents.jobCreate', { value: {} });
    await expect(part(page, 'job-form')).toHaveCount(0);
  });

  test('a redraw of the list leaves the focus on the same button of the same agent', async ({ page }) => {
    await lab(page, { 'agents.list': [{ value: [AGENT, AGENT2] }] });
    await mount(page, '/components/agents.js', 'agentsView');
    await page.locator('#lab [data-agent="a2"] [data-part="agent-edit"]').focus();
    await script(page, 'agents.list', [{ value: [{ ...AGENT, status: 'working' }, AGENT2] }]);
    await emit(page, 'agent.updated');
    await expect(page.locator('#lab [data-agent="a1"]')).toHaveAttribute('data-status', 'working');
    expect(await focused(page)).toBe('agent-edit a2');
  });

  test('a sheet closed after the list was redrawn under it gives the focus back to the button that opened it', async ({ page }) => {
    await lab(page, { 'agents.list': [{ value: [AGENT, AGENT2] }] });
    await mount(page, '/components/agents.js', 'agentsView');
    await page.locator('#lab [data-agent="a2"] [data-part="agent-edit"]').click();
    await expect(page.locator('[data-part="sheet"]')).toBeVisible();
    await script(page, 'agents.list', [{ value: [{ ...AGENT, status: 'working' }, AGENT2] }]);
    await emit(page, 'agent.updated');
    await expect(page.locator('#lab [data-agent="a1"]')).toHaveAttribute('data-status', 'working');
    await page.locator('[data-part="agent-cancel"]').click();
    expect(await focused(page)).toBe('agent-edit a2');
  });

  test('a job that comes back for review starts with a closed, empty note', async ({ page }) => {
    await lab(page, { 'agents.list': [{ value: [AGENT] }], 'agents.jobs': [{ value: [JOB] }] });
    await mount(page, '/components/agents.js', 'agentsView');
    await part(page, 'job-revise').click();
    await part(page, 'job-note').fill('once more');

    // a redraw while the note is being typed keeps both the text and the focus
    await emit(page, 'agent.job');
    await expect(part(page, 'job-note')).toHaveValue('once more');
    await expect(part(page, 'job-note')).toBeFocused();

    await script(page, 'agents.jobs', [{ value: [{ ...JOB, status: 'running' }] }]);
    await emit(page, 'agent.job');
    await expect(part(page, 'review-item')).toHaveCount(0);
    await script(page, 'agents.jobs', [{ value: [JOB] }]);
    await emit(page, 'agent.job');
    await expect(part(page, 'review-item')).toHaveCount(1);
    await expect(part(page, 'job-sendback')).toBeHidden();
    await part(page, 'job-revise').click();
    await expect(part(page, 'job-note')).toHaveValue('');
  });

  test('each delete button of a job names its job', async ({ page }) => {
    const jobs = [
      { ...JOB, status: 'done' },
      { ...JOB, id: 'j2', title: 'Write notes', status: 'done' },
    ];
    await lab(page, { 'agents.list': [{ value: [AGENT] }], 'agents.jobs': [{ value: jobs }] });
    await mount(page, '/components/agents.js', 'agentsView');
    await expect(part(page, 'job-delete')).toHaveCount(2);
    const labels = await part(page, 'job-delete').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
    expect(labels).toEqual(['Delete job: Tidy up', 'Delete job: Write notes']);
  });
});

test.describe('routines', () => {
  const replies = () => ({
    'routines.list': [{ value: [ROUTINE, { ...ROUTINE, id: 'r2', name: 'Evening' }] }],
    'tasks.list': [{ value: [TASK] }],
  });

  test('nothing says "no routines" before the daemon has answered, and a failed load clears once a later one works', async ({ page }) => {
    await lab(page, {
      'routines.list': [{ hold: true }, { error: 'daemon is away' }, { value: [ROUTINE] }],
      'tasks.list': [{ hold: true }],
    });
    await mount(page, '/components/routines.js', 'routinesView');
    await expect(part(page, 'routine-list')).toContainText('Loading');
    await expect(part(page, 'page-empty')).toHaveCount(0);
    await release(page, 'routines.list', { value: [] });
    await release(page, 'tasks.list', { value: [] });
    await expect(part(page, 'page-empty')).toHaveCount(2);

    await emit(page, 'routine.updated');
    await expect(part(page, 'page-error')).toHaveText('daemon is away');
    await emit(page, 'routine.updated');
    await expect(part(page, 'routine-item')).toHaveCount(1);
    await expect(part(page, 'page-error')).toHaveText('');
  });

  test('a redraw of the list leaves the focus on the same control of the same routine', async ({ page }) => {
    await lab(page, replies());
    await mount(page, '/components/routines.js', 'routinesView');
    await page.locator('#lab [data-routine="r2"] [data-part="routine-run"]').focus();
    await emit(page, 'task.updated', { task: { ...TASK, id: 't2', status: 'running' } });
    await expect(part(page, 'task-item')).toHaveCount(2);
    expect(await focused(page)).toBe('routine-run r2');
  });

  test('a sheet closed after the list was redrawn under it gives the focus back to the button that opened it', async ({ page }) => {
    await lab(page, replies());
    await mount(page, '/components/routines.js', 'routinesView');
    await page.locator('#lab [data-routine="r2"] [data-part="routine-edit"]').click();
    await expect(page.locator('[data-part="sheet"]')).toBeVisible();
    await emit(page, 'task.updated', { task: { ...TASK, id: 't2', status: 'running' } });
    await expect(part(page, 'task-item')).toHaveCount(2);
    await page.locator('[data-part="routine-cancel"]').click();
    expect(await focused(page)).toBe('routine-edit r2');
  });

  test('the schedule shortcuts say which one is on', async ({ page }) => {
    await lab(page, replies());
    await mount(page, '/components/routines.js', 'routinesView');
    await page.locator('#lab [data-part="routine-new"]').click();
    const pressed = () =>
      page
        .locator('[data-part="cron-presets"] button')
        .evaluateAll((els) => els.map((el) => `${el.dataset.preset}:${el.getAttribute('aria-pressed')}`));
    expect(await pressed()).toEqual(['morning:true', 'weekdays:false', 'hourly:false']);
    await page.locator('[data-part="cron-presets"] [data-preset="hourly"]').click();
    expect(await pressed()).toEqual(['morning:false', 'weekdays:false', 'hourly:true']);
  });
});

test.describe('models', () => {
  test('the answer to an earlier question does not replace the newer table', async ({ page }) => {
    await lab(page, { ...CATALOG, 'models.list': [{ hold: true }, { value: [MODEL, { ...MODEL, name: 'stub-b:1b' }] }] });
    await mount(page, '/components/models.js', 'modelsView');
    await emit(page, 'reconnected');
    await expect(part(page, 'local-model-row')).toHaveCount(2);
    await release(page, 'models.list', { value: [MODEL] });
    await expect(part(page, 'local-model-row')).toHaveCount(2);
  });

  test('a refresh leaves the focus on the same button of the same model, and an unchanged answer leaves the table alone', async ({
    page,
  }) => {
    const second = { ...MODEL, name: 'stub-b:1b' };
    await lab(page, { ...CATALOG, 'models.list': [{ value: [MODEL, second] }] });
    await mount(page, '/components/models.js', 'modelsView');
    await page.locator('#lab [data-model="stub-b:1b"] [data-part="model-delete"]').focus();
    await page.locator('#lab [data-model="stub-b:1b"]').evaluate((el) => el.setAttribute('data-mark', ''));

    await emit(page, 'reconnected');
    await expect(page.locator('#lab [data-model="stub-b:1b"]')).toHaveAttribute('data-mark', '');

    await script(page, 'models.list', [{ value: [{ ...MODEL, loaded: true }, second] }]);
    await emit(page, 'reconnected');
    await expect(part(page, 'model-loaded')).toHaveCount(1);
    expect(await focused(page)).toBe('model-delete stub-b:1b');
  });

  test('a setup that is already running shows as busy on a page that loads meanwhile', async ({ page }) => {
    await lab(page, {
      'models.list': [{ error: 'not running', code: 'unavailable' }],
      'models.ollamaStatus': [{ value: { installed: true, brew: true, running: false, setting: true } }],
    });
    await mount(page, '/components/models.js', 'modelsView');
    await expect(part(page, 'ollama-setup')).toBeDisabled();

    // the end of the setup was missed: the next status says so
    await script(page, 'models.ollamaStatus', [{ value: { installed: true, brew: true, running: false, setting: false } }]);
    await emit(page, 'reconnected');
    await expect(part(page, 'ollama-setup')).toBeEnabled();
  });

  test('the manual start hint fits how Ollama is installed', async ({ page }) => {
    await lab(page, {
      'models.list': [{ error: 'not running', code: 'unavailable' }],
      'models.ollamaStatus': [{ value: { installed: true, brew: true, running: false, setting: false } }],
    });
    await mount(page, '/components/models.js', 'modelsView');
    const commands = page.locator('#lab [data-part="models-down-cmd"]:visible');
    await expect(commands).toHaveText(['ollama serve']);

    await script(page, 'models.ollamaStatus', [{ value: { installed: false, brew: true, running: false, setting: false } }]);
    await emit(page, 'reconnected');
    await expect(commands).toHaveText(['brew install ollama', 'brew services start ollama']);
    await expect(page.locator('#lab [data-part="ollama-manual"] a')).toBeVisible();

    await script(page, 'models.ollamaStatus', [{ value: { installed: false, brew: false, running: false, setting: false } }]);
    await emit(page, 'reconnected');
    await expect(commands).toHaveCount(0);
    await expect(page.locator('#lab [data-part="ollama-manual"] a')).toBeVisible();
  });

  test('a download that starts again gets a row of its own, and its bar has a name', async ({ page }) => {
    await lab(page, { ...CATALOG, 'models.list': [{ value: [MODEL] }] });
    await mount(page, '/components/models.js', 'modelsView');
    await emit(page, 'models.pull', { name: 'qwen:1b', status: 'pulling', done: true, error: 'no such model' });
    const row = page.locator('#lab [data-part="pull-item"][data-model="qwen:1b"]');
    await expect(row).toHaveAttribute('data-state', 'error');

    await emit(page, 'models.pull', { name: 'qwen:1b', status: 'pulling', total: 100, completed: 10 });
    await expect(row).toHaveCount(1);
    await expect(row).not.toHaveAttribute('data-state', /.+/);
    await expect(row.locator('[data-part="pull-status"]')).toHaveText('pulling 10%');
    await expect(row.locator('[data-part="pull-status"]')).not.toHaveClass(/ez-error/);
    await expect(row.locator('[data-part="pull-dismiss"]')).toBeHidden();
    await expect(row.locator('[data-part="pull-bar"]')).toHaveAttribute('aria-label', 'Downloads: qwen:1b');
  });
});

test.describe('accounts', () => {
  const PROVIDERS = [
    { type: 'claude', installed: true, docs: 'https://example.com/claude' },
    { type: 'chatgpt', installed: false, install: 'npm i -g codex', docs: 'https://example.com/codex' },
    { type: 'google', installed: true, docs: 'https://example.com/gemini' },
    { type: 'ollama', installed: true, docs: 'https://example.com/ollama' },
  ];
  const openPanel = (page: Page) =>
    page.evaluate(async () => {
      const { lab } = window as unknown as LabWindow;
      const { accountsPanel } = await import('/components/accounts.js' as string);
      const panel = accountsPanel(lab.ctx);
      lab.outlet.append(panel.root);
      panel.open();
    });

  test('a second Enter while the token is being saved does not add the account twice', async ({ page }) => {
    await lab(page, { 'profiles.providers': [{ value: PROVIDERS }], 'profiles.setToken': [{ hold: true }] });
    await openPanel(page);
    await page.locator('input[data-part="account-name"]').fill('Side');
    await page.locator('[data-part="account-paste"] summary').click();
    await page.locator('[data-part="account-token"]').fill('token-for-the-test');
    await page.locator('[data-part="account-token"]').press('Enter');
    await expect(page.locator('[data-part="account-token-save"]')).toBeDisabled();
    await page.locator('[data-part="account-token"]').press('Enter');
    expect(await calls(page, 'profiles.setToken')).toHaveLength(1);
  });

  test('what the providers answer reaches a sheet that moved on to another provider, and keeps name and focus', async ({ page }) => {
    await lab(page, { 'profiles.providers': [{ hold: true }] });
    await openPanel(page);
    await page.locator('[data-part="provider-option"][data-type="chatgpt"]').click();
    await page.locator('input[data-part="account-name"]').fill('Side');
    await page.locator('[data-part="account-color"]').evaluate((el: HTMLButtonElement) => {
      el.value = '5';
    });
    await page.locator('input[data-part="account-name"]').focus();
    await release(page, 'profiles.providers', { value: PROVIDERS });
    await expect(page.locator('[data-part="account-install"]')).toContainText('npm i -g codex');
    await expect(page.locator('[data-part="provider-option"][data-type="chatgpt"] [data-missing="true"]')).toBeVisible();
    await expect(page.locator('[data-part="account-start"]')).toBeDisabled();
    await expect(page.locator('input[data-part="account-name"]')).toHaveValue('Side');
    await expect(page.locator('input[data-part="account-name"]')).toBeFocused();
    await expect(page.locator('[data-part="account-color"]')).toHaveJSProperty('value', '5');
  });

  test('a local account saved after its sheet was closed does not close the sheet that is open by then', async ({ page }) => {
    await lab(page, { 'profiles.providers': [{ value: PROVIDERS }], 'profiles.add': [{ hold: true }] });
    await openPanel(page);
    await page.locator('[data-part="provider-option"][data-type="ollama"]').click();
    await page.locator('input[data-part="account-name"]').fill('Local');
    await page.locator('[data-part="account-start"]').click();
    await page.locator('[data-part="account-cancel"]').click();
    await page.locator('#lab [data-part="account-add"]').click();
    await expect(page.locator('[data-part="sheet"]')).toBeVisible();
    await release(page, 'profiles.add', { value: { id: 'local', label: 'Local', type: 'ollama', color: 4 } });
    await expect(page.locator('[data-part="sheet"]')).toBeVisible();
    await expect(page.locator('[data-part="account-status"]')).toHaveText('');
  });

  test('a login that finishes after its sheet was closed leaves the next login cancellable', async ({ page }) => {
    await lab(page, {
      'profiles.providers': [{ value: PROVIDERS }],
      'profiles.linkStart': [
        { value: { flowId: 'flow-1', url: 'https://example.com/1' } },
        { value: { flowId: 'flow-2', url: 'https://example.com/2' } },
      ],
      'profiles.linkFinish': [{ hold: true }],
      'profiles.linkCancel': [{ value: {} }],
    });
    await openPanel(page);
    await page.locator('input[data-part="account-name"]').fill('Side');
    await page.locator('[data-part="account-start"]').click();
    await page.locator('[data-part="account-code"]').fill('1234');
    await page.locator('[data-part="account-finish"]').click();
    await page.locator('[data-part="account-cancel"]').click();

    await page.locator('#lab [data-part="account-add"]').click();
    await page.locator('input[data-part="account-name"]').fill('Side');
    await page.locator('[data-part="account-start"]').click();
    await expect(page.locator('[data-part="account-code"]')).toBeVisible();
    await release(page, 'profiles.linkFinish', { value: { id: 'side', label: 'Side', type: 'claude', color: 3 } });
    await page.locator('[data-part="account-cancel"]').click();
    expect(await calls(page, 'profiles.linkCancel')).toEqual([{ flowId: 'flow-1' }, { flowId: 'flow-2' }]);
  });

  test('an account that could not be removed says so in the sheet it was removed from', async ({ page }) => {
    await lab(page, { 'profiles.remove': [{ error: 'still in use' }], 'profiles.mcp': [{ value: [] }] });
    await mount(page, '/components/accounts-view.js', 'accountsView');
    await page.locator('#lab [data-profile="personal"] [data-part="profile-edit"]').click();
    await page.locator('[data-part="account-remove"]').click();
    await page.locator('[data-part="dialog-confirm"]').click();
    await expect(page.locator('[data-part="sheet"] [data-part="profile-test-result"]')).toHaveText('still in use');
    await expect(page.locator('[data-part="sheet"] [data-part="profile-test-result"]')).toHaveClass(/ez-error/);
  });

  test('the fields of an account have names, and a redraw under the sheet does not cost the focus on close', async ({ page }) => {
    await lab(page, { 'profiles.mcp': [{ value: [] }] });
    await mount(page, '/components/accounts-view.js', 'accountsView');
    await page.locator('#lab [data-profile="work"] [data-part="profile-edit"]').click();
    const sheet = page.locator('[data-part="sheet"]');
    await expect(sheet.getByLabel('Name')).toHaveValue('Work');
    for (const name of ['profile-label', 'profile-dirs'])
      expect(await sheet.locator(`[data-part="${name}"]`).evaluate((el: HTMLInputElement) => el.labels?.length)).toBe(1);

    await emit(page, 'profile.limits', { profileId: 'work', windows: [{ key: 'five_hour', utilization: 0.4, resetsAt: null }] });
    await expect(page.locator('#lab [data-profile="work"] [data-part="window"]')).toHaveCount(1);
    await expect(page.locator('#lab [data-profile="work"] [data-part="window"]')).toHaveAttribute('title', 'reset unknown');
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    expect(await focused(page)).toBe('profile-edit work');
  });

  test('Save in the account sheet is off while the save is on its way', async ({ page }) => {
    await lab(page, { 'profiles.mcp': [{ value: [] }], 'profiles.update': [{ hold: true }] });
    await mount(page, '/components/accounts-view.js', 'accountsView');
    await page.locator('#lab [data-profile="work"] [data-part="profile-edit"]').click();
    const save = page.locator('[data-part="sheet-foot"] [data-part="profile-save"]');
    await save.click();
    await expect(save).toBeDisabled();
    await release(page, 'profiles.update', { value: PROFILES[1] });
    await expect(page.locator('[data-part="profile-editor-msg"]')).toHaveText('Saved.');
    await expect(save).toBeEnabled();
    expect(await calls(page, 'profiles.update')).toHaveLength(1);
  });

  test('the account chip announces the list it opens', async ({ page }) => {
    await lab(page);
    const popup = await page.evaluate(async () => {
      const { accountChip } = await import('/components/account-chip.js' as string);
      return accountChip('ns-profile', () => {}).getAttribute('aria-haspopup');
    });
    expect(popup).toBe('listbox');
  });
});

test.describe('folder picker', () => {
  const dir = (path: string) => ({ name: path.split('/').pop(), path, type: 'dir' });
  const open = (page: Page) =>
    page.evaluate(async () => {
      const { lab } = window as unknown as LabWindow;
      const { openFolderPicker } = await import('/components/folder-picker.js' as string);
      const anchor = document.createElement('button');
      anchor.textContent = 'Folder';
      lab.outlet.append(anchor);
      openFolderPicker(anchor, { client: lab.ctx.client, onPick: () => {} });
    });

  test('the folder that was opened last is the one shown, whatever answers first', async ({ page }) => {
    await lab(page, {
      'files.roots': [{ value: ['/Users/me'] }],
      'files.list': [{ value: [dir('/Users/me/slow'), dir('/Users/me/fast')] }, { hold: true }, { value: [dir('/Users/me/fast/inner')] }],
    });
    await open(page);
    const rows = page.locator('[data-part="cwd-list"] [data-part="choice-row"]');
    await expect(rows).toHaveCount(2);
    await rows.first().click();
    // the parent of what is typed: the way to open another folder while the first is still loading
    await page.locator('[data-part="cwd-input"]').fill('/Users/me/fast/x');
    await page.locator('[data-part="cwd-up"]').click();
    await expect(rows).toHaveText(['inner']);
    await release(page, 'files.list', { value: [dir('/Users/me/slow/old')] });
    await expect(rows).toHaveText(['inner']);
    await expect(page.locator('[data-part="cwd-input"]')).toHaveValue('/Users/me/fast');
  });

  test('stepping into a folder keeps the focus in the picker, and the rows are buttons in a named group', async ({ page }) => {
    await lab(page, {
      'files.roots': [{ value: ['/Users/me'] }],
      'files.list': [{ value: [dir('/Users/me/one')] }, { value: [dir('/Users/me/one/two')] }, { value: [] }],
    });
    await open(page);
    const rows = page.locator('[data-part="cwd-list"] [data-part="choice-row"]');
    await rows.first().focus();
    await page.keyboard.press('Enter');
    await expect(rows).toHaveText(['two']);
    await expect(rows.first()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-part="cwd-empty"]')).toBeVisible();
    await expect(page.locator('[data-part="cwd-input"]')).toBeFocused();

    await expect(page.locator('[data-part="cwd-list"]')).toHaveAttribute('role', 'group');
    await expect(page.locator('[data-part="cwd-list"] [role="option"]')).toHaveCount(0);
  });
});

test.describe('model picker', () => {
  const MODELS = [
    { id: 'opus', label: 'Opus' },
    { id: 'claude-opus-4-8', label: 'Opus 4.8' },
    { id: 'haiku', label: 'Haiku' },
  ];
  const open = (page: Page) =>
    page.evaluate(async (models) => {
      const { lab } = window as unknown as LabWindow;
      const { openModelPicker } = await import('/components/model-picker.js' as string);
      const anchor = document.createElement('button');
      anchor.id = 'anchor';
      anchor.textContent = 'Model';
      const after = document.createElement('button');
      after.id = 'after';
      after.textContent = 'Next';
      lab.outlet.append(anchor, after);
      openModelPicker(anchor, { models, value: 'haiku', onSelect: () => {} });
    }, MODELS);

  test('Tab closes the picker and moves on from the button that opened it', async ({ page }) => {
    await lab(page);
    await open(page);
    await expect(page.locator('[data-part="model-picker"]')).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.locator('[data-part="model-picker"]')).toHaveCount(0);
    await expect(page.locator('#after')).toBeFocused();
  });

  test('Home and End go to the first and the last row', async ({ page }) => {
    await lab(page);
    await open(page);
    await page.keyboard.press('Home');
    await expect(page.locator('[data-part="model-picker"] [data-family="opus"]')).toBeFocused();
    await page.keyboard.press('End');
    await expect(page.locator('[data-part="model-picker"] [data-family="haiku"]')).toBeFocused();
  });

  test('the side menu closes when the pointer moves to a row that has none, and the rows say which model is chosen', async ({ page }) => {
    await lab(page);
    await open(page);
    const opus = page.locator('[data-part="model-picker"] [data-family="opus"]');
    const haiku = page.locator('[data-part="model-picker"] [data-family="haiku"]');
    await opus.hover();
    await expect(page.locator('[data-part="model-sub"]')).toBeVisible();
    await expect(opus).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('[data-part="model-sub"] [data-model="claude-opus-4-8"]')).toHaveAttribute('role', 'menuitemradio');
    await haiku.hover();
    await expect(page.locator('[data-part="model-sub"]')).toHaveCount(0);
    await expect(opus).toHaveAttribute('aria-expanded', 'false');

    await expect(opus).toHaveAttribute('role', 'menuitem');
    await expect(haiku).toHaveAttribute('role', 'menuitemradio');
    await expect(haiku).toHaveAttribute('aria-checked', 'true');
  });
});

test('run fields: a model list that could not be loaded leaves the saved model alone and is asked for again', async ({ page }) => {
  await lab(page, {
    'profiles.models': [{ error: 'daemon is away' }, { value: [{ id: 'default' }, { id: 'claude-opus-4-8', label: 'Opus 4.8' }] }],
  });
  const fields = () =>
    page.evaluate(async () => {
      const { lab } = window as unknown as LabWindow;
      const { runFields } = await import('/components/run-fields.js' as string);
      const run = runFields(lab.ctx, {
        profileId: 'work',
        model: 'claude-opus-4-8',
        profilePart: 'p',
        modelPart: 'm',
        idPrefix: `rf${lab.calls.length}`,
      });
      await new Promise((r) => setTimeout(r, 50));
      return run.value();
    });
  expect(await fields()).toEqual({ profileId: 'work', model: 'claude-opus-4-8' });
  expect(await fields()).toEqual({ profileId: 'work', model: 'claude-opus-4-8' });
  expect(await calls(page, 'profiles.models')).toHaveLength(2);
});

const SKILL = { id: 'notes', name: 'notes', description: 'Old', folder: '/s/notes', enabled: true, scope: 'all' };
const SERVER = { id: 'm1', name: 'fake', transport: 'stdio', command: 'node', args: [], env: [], enabled: true, scope: 'all' };

test.describe('skills and MCP servers', () => {
  test('an edit sheet whose text arrives after the page was left does not open over the next page', async ({ page }) => {
    await lab(page, { 'skills.list': [{ value: { skills: [SKILL] } }], 'skills.get': [{ hold: true }] });
    await mountKeep(page, '/components/skills.js', 'skillsView');
    await part(page, 'skill-edit').click();
    await leave(page);
    await release(page, 'skills.get', { value: { text: '# notes' } });
    await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);
  });

  test('skills: a first list that answers after an update does not bring the older list back', async ({ page }) => {
    await lab(page, { 'skills.list': [{ hold: true }] });
    await mount(page, '/components/skills.js', 'skillsView');
    await emit(page, 'skills.updated', { skills: [{ ...SKILL, id: 'newer', name: 'newer' }] });
    await release(page, 'skills.list', { value: { skills: [SKILL] } });
    await expect(part(page, 'skill-item')).toHaveCount(1);
    await expect(part(page, 'skill-item')).toHaveAttribute('data-skill', 'newer');
  });

  test('MCP: a first list that answers after an update does not bring the older list back', async ({ page }) => {
    await lab(page, { 'mcp.list': [{ hold: true }] });
    await mount(page, '/components/mcp.js', 'mcpView');
    await emit(page, 'mcp.updated', { servers: [{ ...SERVER, id: 'newer', name: 'newer' }] });
    await release(page, 'mcp.list', { value: [SERVER] });
    await expect(part(page, 'mcp-item')).toHaveCount(1);
    await expect(part(page, 'mcp-item')).toHaveAttribute('data-mcp', 'newer');
  });

  for (const [name, file, view, row] of [
    ['memory', '/components/memory.js', 'memoryView', 'memory-item'],
    ['prompts', '/components/prompts.js', 'promptsView', 'prompt-item'],
  ] as const) {
    test(`${name}: a first list that answers after an update does not bring the older list back`, async ({ page }) => {
      const older = name === 'memory' ? { id: 'b1', title: 'Old', text: 'one', enabled: true, scope: 'all' } : PROMPT;
      const newer = { ...older, id: 'newer' };
      await lab(page, { [`${name}.list`]: [{ hold: true }] });
      await mount(page, file, view);
      // the app puts the list of the event in the state, then the page hears it
      await page.evaluate(
        ({ name, newer }) => {
          const { lab } = window as unknown as LabWindow;
          (lab.ctx.state as { set(patch: object): void }).set({ [name]: [newer] });
        },
        { name, newer },
      );
      await emit(page, `${name}.updated`, { [name === 'memory' ? 'blocks' : 'prompts']: [newer] });
      await release(page, `${name}.list`, { value: [older] });
      await expect(part(page, row)).toHaveCount(1);
      await expect(part(page, row)).toHaveAttribute(name === 'memory' ? 'data-memory' : 'data-prompt', 'newer');
    });
  }

  test('MCP: an edited server loses its old check at once, also when mcp.updated came before the reply', async ({ page }) => {
    await lab(page, {
      'mcp.list': [{ value: [SERVER] }],
      'mcp.test': [{ value: { ok: true, tools: [{ name: 'echo' }, { name: 'add' }] } }],
      'mcp.update': [{ hold: true }],
    });
    await mount(page, '/components/mcp.js', 'mcpView');
    await part(page, 'mcp-test-run').click();
    await expect(part(page, 'mcp-test')).toHaveAttribute('data-state', 'ok');
    // said once by a node that stays, not by the rows that are rebuilt
    await expect(part(page, 'mcp-test-status')).toHaveText('fake: 2 tools');
    await expect(page.locator('#lab [data-part="mcp-item"] [role="status"]')).toHaveCount(0);
    await part(page, 'mcp-edit').click();
    await page.locator('[data-part="mcp-save"]').click();
    await emit(page, 'mcp.updated', { servers: [{ ...SERVER }] });
    await expect(part(page, 'mcp-test')).toHaveCount(1);
    await release(page, 'mcp.update', { value: SERVER });
    await expect(part(page, 'mcp-test')).toHaveCount(0);
  });

  test('MCP: the environment and the headers are groups named by a legend', async ({ page }) => {
    await lab(page, { 'mcp.list': [{ value: [] }] });
    await mount(page, '/components/mcp.js', 'mcpView');
    await page.evaluate(() => (document.querySelector('[data-part="mcp-new"]') as HTMLElement).click());
    await expect(page.getByRole('group', { name: 'Environment variables' })).toBeVisible();
  });
});

test.describe('settings', () => {
  test('a failed change of the startup switches, followed by a failed reload, leaves them usable', async ({ page }) => {
    const on = { manager: 'launchd', atLogin: false, openDesktop: false, service: false };
    await lab(page, {
      'startup.get': [{ value: on }, { error: 'daemon is away' }],
      'startup.set': [{ error: 'could not write' }],
      hello: [{ value: { version: '1', protocol: 1 } }],
      'audit.list': [{ value: [] }],
    });
    await mount(page, '/components/settings.js', 'settingsView');
    const login = part(page, 'startup-login');
    await expect(login).toBeEnabled();
    await login.click();
    await expect(part(page, 'startup-state')).toHaveText('daemon is away');
    await expect(login).toBeEnabled();
    await expect(login).not.toBeChecked();
  });
});

test.describe('usage', () => {
  test('a burst of usage reports asks for the summary once', async ({ page }) => {
    await page.clock.install();
    await lab(page, { 'system.stats': [{ hold: true }] });
    await mount(page, '/components/usage.js', 'usageView');
    await expect.poll(async () => (await calls(page, 'usage.summary')).length).toBe(1);
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 500);
    await page.evaluate(() => {
      const { lab } = window as unknown as LabWindow;
      const state = lab.ctx.state as { set(patch: object): void };
      for (let i = 0; i < 5; i++) for (const fn of lab.listeners['session.usage'] ?? []) fn({});
      for (let i = 0; i < 5; i++) state.set({});
    });
    await page.clock.runFor(60_000);
    expect(await calls(page, 'usage.summary')).toHaveLength(2);
  });

  test('the range and grouping buttons say which one is on', async ({ page }) => {
    await lab(page, { 'system.stats': [{ hold: true }] });
    await mount(page, '/components/usage.js', 'usageView');
    const pressed = (name: string) =>
      page
        .locator(`#lab [data-part="${name}"] button`)
        .evaluateAll((els) => els.map((el) => `${el.dataset.value}:${el.getAttribute('aria-pressed')}`));
    expect(await pressed('usage-range')).toEqual(['today:false', '7d:true', '30d:false']);
    await page.locator('#lab [data-part="usage-group"] [data-value="day"]').click();
    expect(await pressed('usage-group')).toEqual(['profile:false', 'model:false', 'day:true']);
  });
});

const PROMPT = { id: 'p1', name: 'review', description: '', text: 'Review this', scope: 'all' };

test.describe('edit sheet', () => {
  test('a second submit while the save is on its way saves once', async ({ page }) => {
    await lab(page, { 'prompts.list': [{ value: [] }], 'prompts.create': [{ hold: true }] });
    await mount(page, '/components/prompts.js', 'promptsView');
    await part(page, 'prompts-new').click();
    await page.locator('[data-part="prompt-name-input"]').fill('review');
    await page.locator('[data-part="prompt-text-input"]').fill('Review this');
    // a disabled Save already stops a second Enter or click; requestSubmit() does not look at it
    await page.evaluate(() => {
      const form = document.querySelector<HTMLFormElement>('[data-part="prompt-form"]');
      form?.requestSubmit();
      form?.requestSubmit();
    });
    // a submit sends at once, so a second request would already be counted here
    expect(await calls(page, 'prompts.create')).toHaveLength(1);
    await release(page, 'prompts.create', { value: PROMPT });
    await expect(page.locator('[data-part="sheet"]')).toHaveCount(0);
  });

  test('leaving while the save is on its way waits for it: no discard question, and a failed save keeps the page', async ({ page }) => {
    await lab(page, { 'prompts.list': [{ value: [PROMPT] }], 'prompts.update': [{ hold: true }] });
    await mount(page, '/components/prompts.js', 'promptsView');
    const from = await page.evaluate(() => location.hash);
    const sheet = page.locator('[data-part="sheet"]');
    const leaveTo = (hash: string) =>
      page.evaluate((h) => {
        location.hash = h;
      }, hash);

    await part(page, 'prompt-edit').click();
    await page.locator('[data-part="prompt-text-input"]').fill('Review this twice');
    await page.locator('[data-part="prompt-save"]').click();
    await expect.poll(() => calls(page, 'prompts.update')).toHaveLength(1);
    await leaveTo('#/usage');
    await release(page, 'prompts.update', { error: 'disk full' });
    await expect(page.locator('[data-part="sheet-msg"]')).toHaveText('disk full');
    await expect(sheet).toHaveCount(1);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe(from);

    await page.locator('[data-part="prompt-save"]').click();
    await expect.poll(() => calls(page, 'prompts.update')).toHaveLength(2);
    await leaveTo('#/usage');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await release(page, 'prompts.update', { value: { ...PROMPT, text: 'Review this twice' } });
    await expect(sheet).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/usage');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
  });

  test('Escape, the close button and a click beside the sheet wait for a save on its way', async ({ page }) => {
    await lab(page, { 'prompts.list': [{ value: [PROMPT] }], 'prompts.update': [{ hold: true }] });
    await mount(page, '/components/prompts.js', 'promptsView');
    const sheet = page.locator('[data-part="sheet"]');
    const dialog = page.locator('dialog[open]');
    const editAndSave = async (n: number) => {
      if (!(await sheet.count())) await part(page, 'prompt-edit').click();
      await page.locator('[data-part="prompt-text-input"]').fill(`Review this ${n}`);
      await page.locator('[data-part="prompt-save"]').click();
      await expect.poll(() => calls(page, 'prompts.update')).toHaveLength(n);
    };

    await editAndSave(1);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await release(page, 'prompts.update', { error: 'disk full' });
    await expect(page.locator('[data-part="sheet-msg"]')).toHaveText('disk full');
    await expect(dialog).toHaveCount(1);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toHaveCount(1);

    await editAndSave(2);
    await page.locator('[data-part="sheet-close"]').click();
    await expect(dialog).toHaveCount(0);
    await release(page, 'prompts.update', { value: { ...PROMPT, text: 'Review this 2' } });
    await expect(sheet).toHaveCount(0);
    await expect(dialog).toHaveCount(0);

    await editAndSave(3);
    await page.locator('[data-part="sheet-scrim"]').click({ position: { x: 10, y: 10 } });
    await expect(dialog).toHaveCount(0);
    await release(page, 'prompts.update', { value: { ...PROMPT, text: 'Review this 3' } });
    await expect(sheet).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
  });

  test('"Only these accounts" with none ticked asks for an account and sends nothing', async ({ page }) => {
    await lab(page, { 'prompts.list': [{ value: [] }] });
    await mount(page, '/components/prompts.js', 'promptsView');
    await part(page, 'prompts-new').click();
    await page.locator('[data-part="prompt-name-input"]').fill('review');
    await page.locator('[data-part="prompt-text-input"]').fill('Review this');
    await page.locator('[data-part="prompt-scope-some"]').check();
    await page.locator('[data-part="prompt-save"]').click();
    await expect(page.locator('[data-part="sheet-msg"]')).toHaveText('Pick at least one account, or All accounts.');
    await expect(page.locator('[data-part="sheet"]')).toHaveCount(1);
    expect(await calls(page, 'prompts.create')).toHaveLength(0);
  });

  test('"Cancel" in the delete question keeps the sheet and what was typed', async ({ page }) => {
    await lab(page, { 'prompts.list': [{ value: [PROMPT] }] });
    await mount(page, '/components/prompts.js', 'promptsView');
    await part(page, 'prompt-edit').click();
    await page.locator('[data-part="prompt-text-input"]').fill('Review this twice');
    await page.locator('[data-part="prompt-delete"]').click();
    await page.locator('dialog[open] button:not([data-part])').click();
    // the dialog leaves the page as it answers, so the sheet has had its say by then
    await expect(page.locator('[data-part="session-dialog"]')).toHaveCount(0);
    await expect(page.locator('[data-part="sheet"]')).toHaveCount(1);
    await expect(page.locator('[data-part="prompt-text-input"]')).toHaveValue('Review this twice');
    expect(await calls(page, 'prompts.delete')).toHaveLength(0);
  });

  test('a field reads out its hint with the control', async ({ page }) => {
    await lab(page, { 'prompts.list': [{ value: [] }] });
    await mount(page, '/components/prompts.js', 'promptsView');
    await part(page, 'prompts-new').click();
    await expect(page.getByRole('textbox', { name: 'Name' })).toHaveAccessibleDescription('Lower-case letters, digits, - and _');
    await expect(page.getByRole('textbox', { name: 'Text' })).toHaveAccessibleDescription('$ARGUMENTS: the text after the name');
  });
});
