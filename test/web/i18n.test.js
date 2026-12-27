import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { I18N_NAMESPACES, t } from '../../web/core/ui.js';
import { loadTranslations } from './helpers.js';

const dir = new URL('../../web/i18n/', import.meta.url);
/** @typedef {{ [key: string]: string | Texts }} Texts a translation file: texts, grouped under keys */
/**
 * @param {string} name
 * @returns {Texts} the files under web/i18n are written by hand in this shape
 */
const read = (name) => JSON.parse(readFileSync(new URL(name, dir), 'utf8'));
/**
 * @param {Texts} o
 * @returns {string[]} the dotted key of every text
 */
const keys = (o, prefix = '') =>
  Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]));
/** @param {unknown} s */
const vars = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
/**
 * @param {Texts} o
 * @param {string} key
 * @returns {string | Texts | undefined}
 */
const at = (o, key) =>
  key.split('.').reduce((/** @type {string | Texts | undefined} */ x, k) => (typeof x === 'object' ? x[k] : undefined), o);

for (const file of ['', ...I18N_NAMESPACES.map((ns) => `.${ns}`)]) {
  test(`i18n${file || ' (base)'}: Dutch and English have the same keys and the same placeholders`, () => {
    const nl = read(`nl${file}.json`),
      en = read(`en${file}.json`);
    assert.deepEqual(keys(nl).sort(), keys(en).sort());
    for (const k of keys(nl)) assert.deepEqual(vars(at(nl, k)), vars(at(en, k)), `placeholders of ${k}`);
  });
}

test('every translation file belongs to a namespace the app loads', () => {
  const expected = ['nl', 'en'].flatMap((l) => [`${l}.json`, ...I18N_NAMESPACES.map((ns) => `${l}.${ns}.json`)]).sort();
  assert.deepEqual(
    readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort(),
    expected,
  );
});

test('t: dotted keys, variables, and the key itself when there is no translation', async () => {
  await loadTranslations('nl');
  assert.equal(t('usage.limits.resets', { when: 'morgen' }), 'reset morgen');
  assert.equal(t('usage.limits.resets'), 'reset {when}');
  assert.equal(t('no.such.key'), 'no.such.key');
  assert.equal(t('session.approval.always', { tool: 'Bash' }), 'Bash altijd toestaan in deze sessie');
});

/** All English texts as the app sees them: the base file with every namespace file under its own key. */
const english = () => {
  const en = read('en.json');
  for (const ns of I18N_NAMESPACES) {
    const base = en[ns];
    en[ns] = { ...(typeof base === 'object' ? base : {}), ...read(`en.${ns}.json`) };
  }
  return en;
};
const web = new URL('../../web/', import.meta.url);
/** Every .js file under web/ as one string, vendor excluded. */
const source = readdirSync(web, { recursive: true })
  .map(String)
  .filter((path) => path.endsWith('.js') && !path.startsWith('vendor'))
  .map((path) => readFileSync(new URL(path, web), 'utf8'))
  .join('\n');

/** Keys written out in a call: t('a.b') and both sides of t(x ? 'a.b' : 'c.d'). */
const literalKeys = new Set([
  ...[...source.matchAll(/\bt\(\s*'([^']+)'/g)].map((m) => m[1]),
  ...[...source.matchAll(/\bt\([^\n]*?\?\s*'([\w-]+(?:\.[\w-]+)+)'\s*:\s*'([\w-]+(?:\.[\w-]+)+)'/g)].flatMap((m) => [m[1], m[2]]),
]);

/**
 * Keys built at run time. An entry ending in a dot stands for every key below it and must occur in web/ as the start
 * of a template (`prefix${…}`), so keep each as narrow as the code: a prefix hides every unused key below it.
 */
const DYNAMIC = [
  'conn.', // app.js: the status of the connection
  'sidebar.status.', // sidebar.js: the status of a session
  ...['today', 'yesterday', 'earlier'].map((bucket) => `sidebar.${bucket}`), // sidebar.js: t(`sidebar.${bucket}`)
  'newSession.mode.', // PermissionMode
  'newSession.modeShort.', // PermissionMode
  'newSession.efforts.', // Effort
  'newSession.kinds.', // SessionKind
  'newSession.kindHint.', // SessionKind
  'newSession.unavailable.', // UnavailableReason
  'settings.sections.', // settings.js: the heading of a section
  'settings.languages.',
  'settings.audit.', // settings.js: the columns of the audit table
  ...['service', 'installed', 'off', 'unsupported'].map((state) => `settings.startup.${state}`), // settings.js: the state of Startup
  'session.status.', // SessionStatus
  'session.mode.', // PermissionMode
  'session.effort.', // Effort
  'session.tasks.status.', // AgentTaskStatus
  'session.mcp.status.', // util.js: the state of an MCP server
  'session.cmd.', // commands.js: the name of a built-in command, or the kind of a custom one
  // toolcall.js: t(`session.approval.${kind}`) with how the card ended ('always' is also written out)
  ...['allowed', 'denied', 'resolved'].map((outcome) => `session.approval.${outcome}`),
  // session.js: t(`session.${kind}.title`) and .pick, kind being transfer or handover
  ...['session.transfer.pick', 'session.handover.title', 'session.handover.pick'],
  'accounts.what.', // ProfileType
  'accounts.client.', // ProfileType
  'accounts.namePlaceholder.', // ProfileType
  'accounts.confirmRemove.', // ProfileType
  'accounts.api.protocols.', // ApiProtocol
  'accounts.api.codeEngines.', // profile-editor.js: codeEngineField, 'auto' | ApiProtocol | 'none'
  ...['installed', 'notInstalled', 'running', 'notRunning'].map((state) => `accounts.${state}`), // accounts.js: statusKey()
  'routines.presets.',
  'routines.modes.', // PermissionMode
  'routines.concurrency.',
  'routines.places.', // routines.js: SessionPlace
  'routines.status.', // the status of a run
  'agents.status.',
  'agents.modes.', // PermissionMode
  'agents.jobs.status.',
  'models.col.', // models.js: the columns of the table
  'models.store.uses.', // model-store.js: the use filters and the use of a pick
  'models.store.fit.', // model-store.js: ModelFit
  'models.store.caps.', // model-store.js: ModelCapability
  'models.kinds.', // models.js: text or images
  'models.sources.', // models.js: ollama or hf
  'models.hf.sorts.', // hf-store.js: HfSort
  'images.shapes.', // images.js: Shape
  'images.states.', // images.js: ImageJobState
  'images.tools.', // toolcall.js: the picture tools
  ...['usage.usage-range', 'usage.usage-group'], // usage.js: t(`usage.${part}`), the label of a group of pills
  'usage.range.', // usage.js: t(`usage.${key}.${v}`)
  'usage.group.', // the same, and the first column of the table
  'usage.col.',
  'usage.sys.',
  'update.state.', // update.js: UpdateState
  'update.phase.', // update.js: UpdatePhase
  'update.result.', // update-panel.js: UpdateResult
  'usage.limits.windows.', // limits.js: windowLabel(), the key of a limit window as the provider names it
  'settings.phone.states.', // phone-access.js: the state of Tailscale
  'settings.phone.links.', // phone-access.js: TailscaleError reason
  'settings.phone.modes.', // phone-access.js: off, tailnet or internet
  'settings.voice.backends.', // voice-settings.js: off, local or api
  'settings.voice.models.',
  'settings.voice.routes.', // voice-settings.js: auto or a VoiceRoute // voice-settings.js: the name and note of each whisper.cpp model
  'settings.voice.state.', // voice-settings.js: ready, notReady or off
  'voice.errors.', // voice-button.js: why the microphone stopped
  'browser.loginErrors.', // browser-pane.js: EzaiLoginResult
  'master.status.', // master.js: LaneState
  'master.mic.state.', // master.js: MicState
  'master.actions.', // master.js: MasterActionKind
  'master.settings.confirms.', // master.js: MasterConfirm
  'master.settings.views.', // master.js: MasterView
  ...['computer.screen', 'computer.accessibility'], // computer-use.js: t(`computer.${pane}`), ComputerPane
  'computer.tools.', // toolcall.js: the action of a computer tool
];
/** Prefixes that are not found as `prefix${` because the key is built in two steps. */
const TWO_STEP = new Set(['usage.range.', 'usage.group.']);

test('every translation key written out in web/ exists', () => {
  const en = english();
  assert.ok(literalKeys.size > 300, 'the search finds the calls of t()');
  assert.deepEqual(
    [...literalKeys].filter((key) => typeof at(en, key) !== 'string'),
    [],
  );
});

test('every translation is used: written out in web/ or built from a listed prefix', () => {
  /** @param {string} key */
  const dynamic = (key) => DYNAMIC.some((entry) => (entry.endsWith('.') ? key.startsWith(entry) : key === entry));
  // a key passed through a table or an argument still stands in the source as a string
  /** @param {string} key */
  const quoted = (key) => source.includes(`'${key}'`);
  const all = keys(english());
  assert.deepEqual(
    all.filter((key) => !literalKeys.has(key) && !quoted(key) && !dynamic(key)),
    [],
    'unused texts: remove them from web/i18n, or list the prefix they are built from',
  );
  const idle = DYNAMIC.filter((entry) => {
    if (!entry.endsWith('.')) return !all.includes(entry) || literalKeys.has(entry);
    return !all.some((key) => key.startsWith(entry)) || !(TWO_STEP.has(entry) || source.includes(`\`${entry}\${`));
  });
  assert.deepEqual(idle, [], 'entries of DYNAMIC that no longer stand for a key built in web/');
});
