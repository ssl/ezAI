// Settings › Voice: what the daemon transcribes recordings with (whisper.cpp on this computer or an API account), and the
// whisper.cpp model it downloads.

import { copyButton } from '../core/copy.js';
import { errText } from '../core/errors.js';
import { fmtBytes, fmtLanguage } from '../core/format.js';
import { pageError } from '../core/page.js';
import { selectField } from '../core/select.js';
import { h, t } from '../core/ui.js';
import { setVoicePrefs, VOICE_LANGUAGES, voicePrefs, voiceRoutes } from '../core/voice.js';

/**
 * @param {object} o
 * @param {Client} o.client
 * @param {() => Profile[]} o.profiles
 * @param {(label: string, id: string, control: HTMLElement) => HTMLElement} o.row
 */
export function voiceSettings({ client, profiles, row }) {
  let alive = true;
  /** @type {VoiceStatus | null} */
  let last = null;
  const state = h('p', { 'data-part': 'voice-state', 'aria-live': 'polite' }, t('common.loading'));
  const err = pageError();
  /** @param {Promise<VoiceStatus>} req */
  const apply = async (req) => {
    err.textContent = '';
    try {
      show(await req);
    } catch (e) {
      if (!alive) return;
      err.textContent = errText(e);
      if (last) show(last);
    }
  };
  const apiAccounts = () => profiles().filter((p) => p.type === 'api' && p.api?.protocol === 'openai');
  /** @param {Record<string, unknown>} patch */
  const set = (patch) => apply(client.request('voice.set', patch));

  const backend = selectField({
    id: 'set-voice-backend',
    'data-part': 'voice-backend',
    options: ['off', 'local', 'api'].map((v) => ({ value: v, label: t(`settings.voice.backends.${v}`) })),
    value: 'off',
    onchange: () => {
      const next = backend.value === 'off' ? null : backend.value;
      const first = apiAccounts()[0];
      set({ backend: next, ...(next === 'api' && !last?.api.profileId && first ? { profileId: first.id } : {}) });
    },
  });

  const language = selectField({
    id: 'set-voice-language',
    'data-part': 'voice-language',
    options: VOICE_LANGUAGES.map((v) => ({ value: v, label: v ? fmtLanguage(v) : t('settings.voice.languageAuto') })),
    value: '',
    onchange: () => set({ language: language.value }),
  });

  // this device: each one has its own ways
  const route = selectField({
    id: 'set-voice-route',
    'data-part': 'voice-route',
    value: voicePrefs().route,
    onchange: () => {
      setVoicePrefs({ route: /** @type {import('../core/voice.js').VoicePrefs['route']} */ (route.value) });
    },
  });
  const routeRow = row(t('settings.voice.route'), 'set-voice-route', route);
  const mute = h('input', {
    class: 'ez-switch',
    type: 'checkbox',
    role: 'switch',
    id: 'set-voice-mute',
    'data-part': 'voice-mute',
    checked: voicePrefs().mute,
    onchange: () => setVoicePrefs({ mute: mute.checked }),
  });
  const muteRow = row(t('settings.voice.mute'), 'set-voice-mute', mute);

  // this computer
  const model = selectField({
    id: 'set-voice-model',
    'data-part': 'voice-model',
    onchange: () => set({ model: model.value }),
  });
  const progress = h('span', { 'data-part': 'voice-progress', role: 'status' });
  const modelAction = h('button', {
    class: 'ez-btn',
    type: 'button',
    'data-part': 'voice-model-action',
    onclick: () => {
      const m = current();
      if (!m) return;
      const name = /** @type {VoiceModelName} */ (m.name);
      apply(client.request(m.installed || m.received !== undefined ? 'voice.remove' : 'voice.download', { model: name }));
    },
  });
  const current = () => last?.local.models.find((m) => m.name === last?.local.model);
  const modelRow = row(
    t('settings.voice.model'),
    'set-voice-model',
    h('div', { 'data-part': 'voice-model-controls' }, progress, modelAction, model),
  );
  const missing = h('span', { 'data-part': 'voice-missing' });
  const install = h('div', { 'data-part': 'voice-install' });
  const toolsRow = row(
    t('settings.voice.tools'),
    'set-voice-tools',
    h('div', { 'data-part': 'voice-tools', id: 'set-voice-tools' }, missing, install),
  );

  // an API account
  const account = selectField({
    id: 'set-voice-account',
    'data-part': 'voice-account',
    onchange: () => set({ profileId: account.value }),
  });
  const noAccount = h('span', { class: 'ez-faint', 'data-part': 'voice-no-account' }, t('settings.voice.noAccount'));
  const accountRow = row(
    t('settings.voice.account'),
    'set-voice-account',
    h('div', { 'data-part': 'voice-account-controls' }, noAccount, account),
  );
  const apiModel = h('input', {
    class: 'ez-input',
    id: 'set-voice-api-model',
    'data-part': 'voice-api-model',
    spellcheck: 'false',
    autocomplete: 'off',
    maxlength: '100',
    onchange: () => set({ apiModel: apiModel.value }),
  });
  const apiModelRow = row(t('settings.voice.apiModel'), 'set-voice-api-model', apiModel);

  /** @param {VoiceStatus} s */
  function show(s) {
    if (!alive) return;
    last = s;
    backend.value = s.backend ?? 'off';
    const routes = voiceRoutes(s);
    route.setOptions(['auto', ...routes].map((v) => ({ value: v, label: t(`settings.voice.routes.${v}`) })));
    route.value = routes.includes(/** @type {never} */ (voicePrefs().route)) ? voicePrefs().route : 'auto';
    routeRow.hidden = !routes.length;
    muteRow.hidden = !routes.includes('record') && !routes.includes('live');
    language.value = s.language;
    state.textContent = t(`settings.voice.state.${s.ready ? 'ready' : s.backend ? 'notReady' : 'off'}`);
    state.setAttribute('data-ready', String(s.ready));

    const local = s.backend === 'local';
    modelRow.hidden = toolsRow.hidden = !local;
    model.setOptions(
      s.local.models.map((m) => ({
        value: m.name,
        label: t('settings.voice.modelOption', {
          name: t(`settings.voice.models.${m.name}.name`),
          size: fmtBytes(m.size),
          note: t(`settings.voice.models.${m.name}.note`),
        }),
      })),
    );
    model.value = s.local.model;
    const m = current();
    const downloading = m?.received !== undefined;
    progress.hidden = !downloading;
    progress.textContent = downloading && m ? t('settings.voice.downloading', { pct: Math.floor(((m.received ?? 0) / m.size) * 100) }) : '';
    modelAction.textContent = downloading
      ? t('settings.voice.cancel')
      : m?.installed
        ? t('settings.voice.remove')
        : t('settings.voice.download');
    modelAction.dataset.variant = downloading || m?.installed ? '' : 'primary';
    if (s.local.error) err.textContent = s.local.error;
    const lacks = [s.local.whisper ? null : 'whisper-cpp', s.local.ffmpeg ? null : 'ffmpeg'].filter((x) => x !== null);
    toolsRow.setAttribute('data-missing', String(lacks.length > 0));
    missing.textContent = lacks.length ? t('settings.voice.missing', { names: lacks.join(', ') }) : t('settings.voice.installed');
    install.replaceChildren(
      ...(lacks.length
        ? [
            h(
              'div',
              { 'data-part': 'cmd-row' },
              h('code', { 'data-part': 'voice-install-cmd' }, `brew install ${lacks.join(' ')}`),
              copyButton({
                text: `brew install ${lacks.join(' ')}`,
                label: t('models.copy'),
                copied: t('models.copied'),
                variant: 'ghost',
                size: 'sm',
              }),
            ),
          ]
        : []),
    );

    const api = s.backend === 'api';
    const accounts = apiAccounts();
    accountRow.hidden = apiModelRow.hidden = !api;
    account.setOptions(accounts.map((p) => ({ value: p.id, label: p.label })));
    account.value = s.api.profileId ?? '';
    account.hidden = !accounts.length;
    noAccount.hidden = accounts.length > 0;
    apiModelRow.hidden = !api || !s.api.profileId;
    if (document.activeElement !== apiModel) apiModel.value = s.api.model;
    apiModel.placeholder = s.api.defaultModel;
  }

  const off = client.on('voice.updated', (e) => show(e.status));
  client
    .request('voice.status')
    .then(show)
    .catch((/** @type {unknown} */ e) => {
      if (alive) state.textContent = errText(e);
    });

  return {
    state,
    body: [
      routeRow,
      muteRow,
      row(t('settings.voice.language'), 'set-voice-language', language),
      row(t('settings.voice.backend'), 'set-voice-backend', backend),
      modelRow,
      toolsRow,
      accountRow,
      apiModelRow,
      err,
    ],
    stop() {
      alive = false;
      off();
    },
  };
}
