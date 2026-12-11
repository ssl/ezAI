// Adding, signing in and removing accounts (admin only).

import { loadApiPresets, PROVIDER_NAMES } from '../core/accounts-data.js';
import { copyButton } from '../core/copy.js';
import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { selectField } from '../core/select.js';
import { field, openSheet, sheetFoot } from '../core/sheet.js';
import { h, icon, profileColorVar, t } from '../core/ui.js';
import { apiChoiceFields, codeEngineField } from './profile-editor.js';

/** @type {ProfileType[]} */
const TYPES = ['claude', 'chatgpt', 'google', 'ollama', 'api'];
/** How many model ids a probe shows. */
const PROBE_SHOWN = 4;
/**
 * Ollama is detected through its server, the others through their binary.
 * @param {ProfileType} type
 * @param {boolean} ok
 */
const statusKey = (type, ok) => `accounts.${type === 'ollama' ? (ok ? 'running' : 'notRunning') : ok ? 'installed' : 'notInstalled'}`;

/**
 * @typedef {object} AccountsPanel
 * @property {HTMLDivElement} root
 * @property {boolean} admin
 * @property {HTMLButtonElement} addBtn
 * @property {(profile?: Profile | null) => void} open
 * @property {(profile: Profile, report?: (text: string) => void) => Promise<boolean>} remove true when the account is gone; `report` gets the error when the caller has a better place for it than the page
 * @property {() => void} dispose
 */
/**
 * @typedef {object} Identity
 * @property {HTMLElement[]} nodes
 * @property {() => void} focus
 * @property {() => { label: string, color: number, isolated?: boolean }} value throws when the name is missing
 */

/**
 * `open()` adds an account, `open(p)` signs p in again.
 * @param {ViewContext} ctx
 * @param {{ addInHeader?: boolean }} [options]
 * @returns {AccountsPanel}
 */
export function accountsPanel(ctx, { addInHeader = false } = {}) {
  const { client, state } = ctx;
  const admin = client.scopes.includes('admin');
  const addBtn = h(
    'button',
    { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'account-add', onclick: () => open() },
    icon('plus'),
    t('settings.accounts.add'),
  );
  const panel = h('div', { 'data-part': 'account-panel', hidden: true });
  /** @type {Sheet | null} */
  let sheet = null;
  const status = h('p', { class: 'ez-faint', 'data-part': 'account-status', 'aria-live': 'polite' });
  const root = h('div', { 'data-part': 'accounts' }, admin && !addInHeader ? addBtn : null, status);
  /** @type {string | null} Claude link flow */
  let flowId = null;
  /** @type {string | null} profile id with a running client sign-in */
  let signingIn = null;
  let generation = 0; // a late reply for a closed panel must not touch the next one
  let opened = 0; // counts sheets, where `generation` also counts every redraw inside one
  /** @type {ProviderStatus[]} */
  let providers = [];
  /** @type {(() => void) | null} */
  let offLogin = null;
  /** @type {ApiPresetId | null} the provider picked for an API account; null: the first one */
  let apiPreset = null;

  const cancelFlow = () => {
    if (flowId) client.request('profiles.linkCancel', { flowId }).catch(() => {});
    if (signingIn) client.request('profiles.loginCancel', { id: signingIn }).catch(() => {});
    flowId = null;
    signingIn = null;
    offLogin?.();
    offLogin = null;
  };
  /** The status line moves back to the page, so the outcome stays readable after the sheet closes. */
  function close() {
    generation++;
    cancelFlow();
    panel.hidden = true;
    panel.replaceChildren();
    root.append(status);
    const s = sheet;
    sheet = null;
    s?.close();
  }
  /**
   * @param {string} text
   * @param {boolean} [error]
   */
  const say = (text, error = false) => {
    status.className = error ? 'ez-error' : 'ez-faint';
    status.textContent = text;
  };
  /** @param {string} text a terse state, such as "Loading…" */
  const note = (text) => h('p', { class: 'ez-faint' }, text);
  // the foot's main button belongs to the step on screen: Start, Finish, Add, or Probe and Save
  const primary = h('span', { 'data-part': 'account-primary' });
  /** @param {...HTMLElement} nodes */
  const setPrimary = (...nodes) => primary.replaceChildren(...nodes);

  /**
   * @param {string} text
   * @param {string} label
   */
  const copyBtn = (text, label) =>
    copyButton({
      text,
      label,
      copied: t('settings.accounts.copied'),
      part: 'account-copy',
      onFail: () => say(t('settings.accounts.copyFailed'), true),
    });

  /**
   * @param {ProfileType} type
   * @returns {Identity}
   */
  function identityFields(type) {
    const label = h('input', {
      class: 'ez-input',
      type: 'text',
      id: 'acc-name',
      'data-part': 'account-name',
      maxlength: '100',
      autocomplete: 'off',
      placeholder: t(`accounts.namePlaceholder.${type}`),
    });
    const used = new Set(state.get().profiles.map((p) => p.color));
    const color = selectField({
      id: 'acc-color',
      'data-part': 'account-color',
      'aria-label': t('settings.accounts.color'),
      options: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
        value: String(n),
        label: t('settings.accounts.colorN', { n }),
        dot: profileColorVar(n),
      })),
      value: String([1, 2, 3, 4, 5, 6, 7, 8].find((n) => !used.has(n)) ?? 1),
    });
    const isolated = h('input', { type: 'checkbox', 'data-part': 'account-isolated' });
    return {
      nodes: [
        field(t('settings.profile.label'), label),
        field(t('settings.accounts.color'), color),
        type === 'claude'
          ? h('label', { class: 'ez-check', 'data-part': 'account-check' }, isolated, t('settings.accounts.isolated'))
          : null,
      ].filter((n) => n !== null),
      focus: () => label.focus(),
      value() {
        if (!label.value.trim()) {
          label.focus();
          throw new Error(t('settings.accounts.nameRequired'));
        }
        return { label: label.value.trim(), color: Number(color.value), ...(type === 'claude' ? { isolated: isolated.checked } : {}) };
      },
    };
  }

  /** @param {ProfileType} type */
  function installNote(type) {
    const info = providers.find((x) => x.type === type);
    if (!info || info.installed) return null;
    return h(
      'div',
      { 'data-part': 'account-install' },
      h('p', {}, t(type === 'ollama' ? 'accounts.startOllama' : 'accounts.install', { client: t(`accounts.client.${type}`) })),
      info.install ? h('code', {}, info.install) : null,
      h(
        'div',
        { 'data-part': 'account-actions' },
        info.install ? copyBtn(info.install, t('accounts.copyCommand')) : null,
        h('a', { class: 'ez-btn', href: info.docs, target: '_blank', rel: 'noopener noreferrer' }, t('accounts.docs')),
      ),
    );
  }

  // Claude: setup token
  /**
   * @param {Profile | null} profile
   * @param {Identity | null} identity
   */
  function claudeSteps(profile, identity) {
    const gen = generation;
    const target = () => (profile ? { id: profile.id } : (identity?.value() ?? {}));
    /** @param {Profile} p */
    const done = (p) => {
      close();
      say(t(profile ? 'settings.accounts.relinked' : 'settings.accounts.added', { name: p.label }));
    };

    const steps = h('div', { 'data-part': 'account-login' });
    const startBtn = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'account-start' },
      t('settings.accounts.start'),
    );
    const resetSteps = () => {
      steps.replaceChildren();
      setPrimary(startBtn);
      startBtn.disabled = false;
    };
    startBtn.addEventListener('click', async () => {
      startBtn.disabled = true;
      say(t('settings.accounts.starting'));
      try {
        const r = await client.request('profiles.linkStart');
        if (gen !== generation) {
          client.request('profiles.linkCancel', { flowId: r.flowId }).catch(() => {});
          return;
        }
        flowId = r.flowId;
        say('');
        showCodeStep(r.url);
      } catch (e) {
        if (gen === generation) {
          startBtn.disabled = false;
          say(errText(e), true);
        }
      }
    });
    /** @param {string} url */
    function showCodeStep(url) {
      const code = h('input', {
        class: 'ez-input',
        type: 'text',
        id: 'acc-code',
        'data-part': 'account-code',
        autocomplete: 'off',
        spellcheck: 'false',
      });
      // in the foot, outside the form it sends
      const finish = h(
        'button',
        { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', form: 'acc-code-form', 'data-part': 'account-finish' },
        t('settings.accounts.finish'),
      );
      setPrimary(finish);
      steps.replaceChildren(
        h('p', {}, t('settings.accounts.step1')),
        h(
          'div',
          { 'data-part': 'account-actions' },
          h(
            'a',
            { class: 'ez-btn', href: url, target: '_blank', rel: 'noopener noreferrer', 'data-part': 'account-link' },
            t('settings.accounts.openLink'),
          ),
          copyBtn(url, t('settings.accounts.copy')),
        ),
        h(
          'form',
          {
            id: 'acc-code-form',
            'data-part': 'account-code-form',
            onsubmit: async (ev) => {
              ev.preventDefault();
              let body;
              try {
                body = { ...target(), flowId, code: code.value.trim() };
                if (!body.code) return code.focus();
              } catch (e) {
                return say(/** @type {Error} */ (e).message, true);
              }
              finish.disabled = true;
              say(t('settings.accounts.checking'));
              try {
                const p = await client.request('profiles.linkFinish', body);
                if (gen !== generation) return; // the flow id belongs to a later login by now
                flowId = null;
                done(p);
              } catch (e) {
                if (gen !== generation) return;
                say(errText(e), true);
                if (/** @type {RequestError | null} */ (e)?.code === 'bad_request')
                  finish.disabled = false; // the login is still open
                else {
                  flowId = null;
                  resetSteps();
                }
              }
            },
          },
          field(t('settings.accounts.code'), code),
        ),
      );
      code.focus();
    }
    resetSteps();

    const token = h('input', {
      class: 'ez-input',
      type: 'password',
      id: 'acc-token',
      'data-part': 'account-token',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const saveToken = h('button', { class: 'ez-btn', type: 'submit', 'data-part': 'account-token-save' }, t('settings.accounts.tokenSave'));
    const paste = h(
      'details',
      { 'data-part': 'account-paste' },
      h('summary', {}, t('settings.accounts.paste')),
      h(
        'form',
        {
          onsubmit: async (ev) => {
            ev.preventDefault();
            let body;
            try {
              body = { ...target(), token: token.value.trim() };
              if (!body.token) return token.focus();
            } catch (e) {
              return say(/** @type {Error} */ (e).message, true);
            }
            saveToken.disabled = true; // a second Enter would add the account twice
            try {
              const p = await client.request('profiles.setToken', body);
              token.value = '';
              if (gen === generation) done(p);
            } catch (e) {
              if (gen === generation) say(errText(e), true);
            }
            saveToken.disabled = false;
          },
        },
        field(t('settings.accounts.token'), token, { hint: t('settings.accounts.tokenHint') }),
        saveToken,
      ),
    );
    return [installNote('claude'), steps, paste];
  }

  // ChatGPT and Google: the provider's client signs in
  /**
   * @param {ProfileType} type
   * @param {Profile | null} profile
   * @param {Identity | null} identity
   */
  function clientSteps(type, profile, identity) {
    const gen = generation;
    const box = h('div', { 'data-part': 'account-login' });
    const missing = installNote(type);
    const start = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'account-start', disabled: !!missing },
      t(profile ? 'accounts.signIn' : 'accounts.addAndSignIn'),
    );
    let target = profile;
    const reset = () => {
      box.replaceChildren();
      setPrimary(start);
      start.disabled = !!missing;
    };
    start.addEventListener('click', async () => {
      let identityValue = null;
      try {
        if (!target) identityValue = identity?.value() ?? null;
      } catch (e) {
        return say(/** @type {Error} */ (e).message, true);
      }
      start.disabled = true;
      say(t('settings.accounts.starting'));
      try {
        // keep the new account if the sign-in has to be retried
        const account = target ?? (await client.request('profiles.add', { type, ...identityValue }));
        target = account;
        if (gen !== generation) return;
        offLogin?.();
        offLogin = client.on('profiles.login', (e) => {
          if (gen !== generation || e.id !== account.id) return;
          signingIn = null;
          if (e.ok) {
            const name = account.label;
            close();
            say(t('accounts.signedIn', { name }));
          } else {
            say(e.error ?? t('settings.testFail', { error: '' }), true);
            reset();
          }
        });
        signingIn = account.id;
        const r = await client.request('profiles.login', { id: account.id });
        if (gen !== generation || !signingIn) return;
        say(t('accounts.waiting'));
        box.replaceChildren(
          ...[
            h('p', {}, t(r.url ? 'accounts.openAndFinish' : 'accounts.finishInBrowser')),
            r.url
              ? h(
                  'div',
                  { 'data-part': 'account-actions' },
                  h(
                    'a',
                    {
                      class: 'ez-btn',
                      'data-variant': 'primary',
                      href: r.url,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                      'data-part': 'account-link',
                    },
                    t('settings.accounts.openLink'),
                  ),
                  copyBtn(r.url, t('settings.accounts.copy')),
                )
              : null,
          ].filter((n) => n !== null),
        );
      } catch (e) {
        if (gen === generation) {
          signingIn = null;
          say(errText(e), true);
          reset();
        }
      }
    });
    reset();
    return [missing, box];
  }

  /** @param {Identity} identity */
  function localSteps(identity) {
    const gen = generation;
    const save = h(
      'button',
      {
        class: 'ez-btn',
        'data-variant': 'primary',
        type: 'button',
        'data-part': 'account-start',
        onclick: async () => {
          let value;
          try {
            value = identity.value();
          } catch (e) {
            return say(/** @type {Error} */ (e).message, true);
          }
          save.disabled = true;
          try {
            const p = await client.request('profiles.add', { type: 'ollama', ...value });
            if (gen !== generation) return; // the sheet was closed, or shows another form by now
            close();
            say(t('settings.accounts.added', { name: p.label }));
          } catch (e) {
            if (gen !== generation) return;
            save.disabled = false;
            say(errText(e), true);
          }
        },
      },
      t('accounts.addLocal'),
    );
    setPrimary(save);
    return [installNote('ollama')];
  }

  // API: a provider preset, its address and a key
  /** @param {Identity} identity */
  function apiSteps(identity) {
    const gen = generation;
    const presets = loadApiPresets(client);
    if (!presets.list) {
      presets.ready
        .then(() => {
          if (gen === generation && !panel.hidden) render('api', null);
        })
        .catch((e) => gen === generation && say(errText(e), true));
      return [note(t('common.loading'))];
    }
    const list = presets.list;
    const preset = list.find((x) => x.id === apiPreset) ?? list[0];
    if (!preset) return [];
    const custom = preset.id === 'custom';
    const picker = selectField({
      id: 'acc-api-preset',
      'data-part': 'api-preset',
      'aria-label': t('accounts.api.preset'),
      options: list.map((x) => ({ value: x.id, label: x.name })),
      value: preset.id,
    });
    // another provider starts from its own address, and a key typed for one provider is never sent to another
    picker.addEventListener('change', () => {
      apiPreset = /** @type {ApiPresetId} */ (picker.value);
      render('api', null);
    });
    const protocol = custom
      ? selectField({
          id: 'acc-api-protocol',
          'data-part': 'api-protocol',
          'aria-label': t('accounts.api.protocol'),
          options: /** @type {ApiProtocol[]} */ (['openai', 'anthropic']).map((x) => ({
            value: x,
            label: t(`accounts.api.protocols.${x}`),
          })),
          value: 'openai',
        })
      : null;
    /**
     * @param {string} id
     * @param {string} part
     * @param {string} value
     */
    const urlInput = (id, part, value) =>
      h('input', {
        class: 'ez-input',
        type: 'url',
        id,
        'data-part': part,
        value,
        autocomplete: 'off',
        spellcheck: 'false',
        maxlength: '2048',
      });
    const baseUrl = urlInput('acc-api-base', 'api-base-url', preset.baseUrl);
    const codeBaseUrl =
      preset.codeBaseUrl !== preset.baseUrl ? urlInput('acc-api-code-base', 'api-code-base-url', preset.codeBaseUrl) : null;
    const keyless = !preset.needsKey && preset.local;
    const key = keyless
      ? null
      : h('input', {
          class: 'ez-input',
          type: 'password',
          id: 'acc-api-key',
          'data-part': 'api-key',
          autocomplete: 'off',
          spellcheck: 'false',
          maxlength: '4096',
        });
    const models = h('p', { class: 'ez-faint', 'data-part': 'api-models', 'aria-live': 'polite' });
    const choices = apiChoiceFields((k) => `acc-api-${k}`, {}, preset.thinkingSwitch);
    // which engine runs code is tested on a server that copies OpenAI's API, and only there
    const engine = preset.codeChoice ? codeEngineField((k) => `acc-api-${k}`, 'auto', true) : null;
    const engineField = engine ? field(t('accounts.api.codeEngine'), engine.select, { hint: t('accounts.api.codeEngineHint') }) : null;
    // only Chat Completions carries the thinking switch, and only an OpenAI base URL leads to both code APIs
    protocol?.addEventListener('change', () => {
      choices.showThinking(protocol.value === 'openai');
      if (engineField) engineField.hidden = protocol.value !== 'openai';
      if (engine) engine.found.textContent = '';
    });
    const advanced = h(
      'details',
      { 'data-part': 'api-advanced' },
      h('summary', {}, t('accounts.api.advanced')),
      codeBaseUrl ? field(t('accounts.api.codeBaseUrl'), codeBaseUrl) : null,
      engineField,
      ...choices.nodes,
    );

    /** The settings both the probe and the save send; throws when something required is missing. */
    const settings = () => {
      const url = baseUrl.value.trim();
      if (!url) {
        baseUrl.focus();
        throw new Error(t('accounts.api.urlRequired'));
      }
      const k = key?.value.trim() ?? '';
      if (preset.needsKey && !k) {
        key?.focus();
        throw new Error(t('accounts.api.keyRequired'));
      }
      const code = codeBaseUrl?.value.trim();
      const { images, thinking } = choices.value();
      const codeProtocol = engine && !engineField?.hidden ? engine.value() : undefined;
      return {
        preset: preset.id,
        baseUrl: url,
        ...(protocol ? { protocol: protocol.value } : {}),
        ...(code ? { codeBaseUrl: code } : {}),
        ...(k ? { key: k } : {}),
        ...(images !== null ? { images } : {}),
        ...(thinking === false ? { thinking } : {}),
        ...(codeProtocol ? { codeProtocol } : {}),
      };
    };
    const probe = h(
      'button',
      {
        class: 'ez-btn',
        type: 'button',
        'data-part': 'api-probe',
        onclick: async () => {
          let body;
          try {
            // the probe lists models and tests the code engine itself
            const { images: _images, thinking: _thinking, codeProtocol: _codeProtocol, ...rest } = settings();
            body = rest;
          } catch (e) {
            return say(/** @type {Error} */ (e).message, true);
          }
          say('');
          probe.disabled = true;
          models.className = 'ez-faint';
          models.textContent = t('accounts.api.probing');
          try {
            const r = await client.request('profiles.probeApi', body);
            if (gen !== generation) return;
            models.className = r.ok ? 'ez-faint' : 'ez-error';
            const ids = r.models.map((m) => m.id);
            models.textContent = !r.ok
              ? (r.error ?? '')
              : ids.length
                ? t('accounts.api.models', {
                    n: ids.length,
                    list: `${ids.slice(0, PROBE_SHOWN).join(', ')}${ids.length > PROBE_SHOWN ? ', …' : ''}`,
                  })
                : t('accounts.api.noModels');
            if (engine && r.code) engine.show(r.code);
            else if (engine) engine.found.textContent = '';
          } catch (e) {
            if (gen !== generation) return;
            models.className = 'ez-error';
            models.textContent = errText(e);
          }
          probe.disabled = false;
        },
      },
      t('accounts.api.probe'),
    );
    const save = h(
      'button',
      {
        class: 'ez-btn',
        'data-variant': 'primary',
        type: 'button',
        'data-part': 'api-save',
        onclick: async () => {
          let body;
          try {
            body = { ...identity.value(), ...settings() };
          } catch (e) {
            return say(/** @type {Error} */ (e).message, true);
          }
          save.disabled = true;
          try {
            const p = await client.request('profiles.addApi', body);
            if (key) key.value = '';
            if (gen !== generation) return;
            close();
            say(t('settings.accounts.added', { name: p.label }));
          } catch (e) {
            if (gen !== generation) return;
            save.disabled = false;
            say(errText(e), true);
          }
        },
      },
      t('accounts.api.save'),
    );
    const docs = preset.docs ? h('a', { href: preset.docs, target: '_blank', rel: 'noopener noreferrer' }, t('accounts.api.docs')) : null;
    setPrimary(probe, save);
    return [
      field(t('accounts.api.preset'), picker),
      protocol ? field(t('accounts.api.protocol'), protocol, { hint: t('accounts.api.protocolHint'), wide: true }) : null,
      field(t('accounts.api.baseUrl'), baseUrl, { hint: docs, wide: true }),
      key
        ? field(t(preset.needsKey ? 'accounts.api.key' : 'accounts.api.keyOptional'), key, { wide: true })
        : note(t('accounts.api.noKeyNeeded')),
      advanced,
      models,
      engine?.found ?? null,
    ].filter((n) => n !== null);
  }

  const FILLED = ['account-name', 'account-color', 'account-isolated'];
  /** @param {string} part */
  const filled = (part) => /** @type {HTMLInputElement | null} */ (panel.querySelector(`[data-part="${part}"]`));
  const nameInput = () => filled('account-name');

  /**
   * @param {ProfileType} type
   * @param {Profile | null} profile
   */
  function render(type, profile) {
    cancelFlow();
    generation++;
    say('');
    const identity = profile ? null : identityFields(type);
    const googleTaken = type === 'google' && !profile && state.get().profiles.some((p) => p.type === 'google');
    const picker = profile
      ? null
      : h(
          'div',
          { 'data-part': 'provider-pick', role: 'group', 'aria-label': t('accounts.provider') },
          TYPES.filter((x) => x !== 'ollama' || !state.get().profiles.some((p) => p.type === 'ollama')).map((x) => {
            const info = providers.find((p) => p.type === x);
            return h(
              'button',
              {
                type: 'button',
                'data-part': 'provider-option',
                'data-type': x,
                'aria-pressed': String(x === type),
                onclick: () => render(x, null),
              },
              h('strong', {}, PROVIDER_NAMES[x]),
              h('span', {}, t(`accounts.what.${x}`)),
              info && x !== 'api' ? h('span', { 'data-missing': String(!info.installed) }, t(statusKey(x, info.installed))) : null,
            );
          }),
        );
    setPrimary();
    const body = googleTaken
      ? [note(t('accounts.googleOnce'))]
      : [
          ...(identity?.nodes ?? []),
          ...(type === 'claude'
            ? claudeSteps(profile, identity)
            : type === 'ollama' || type === 'api'
              ? identity
                ? type === 'api'
                  ? apiSteps(identity)
                  : localSteps(identity)
                : []
              : clientSteps(type, profile, identity)),
        ];
    // what was filled in survives a switch of provider and a redraw
    const kept = FILLED.map((part) => filled(part)).map((el) => (el?.type === 'checkbox' ? el.checked : el?.value));
    const focused = /** @type {HTMLElement | null} */ (panel.contains(document.activeElement) ? document.activeElement : null);
    panel.replaceChildren(...[picker, ...body].filter((n) => n !== null));
    FILLED.forEach((part, i) => {
      const el = filled(part),
        was = kept[i];
      if (!el || was === undefined || was === '') return;
      if (typeof was === 'boolean') el.checked = was;
      else el.value = was;
    });
    if (focused && !panel.contains(document.activeElement))
      /** @type {HTMLElement | null} */ (
        panel.querySelector(
          focused.dataset.part === 'provider-option'
            ? `[data-part="provider-option"][data-type="${focused.dataset.type}"]`
            : `[data-part="${focused.dataset.part}"]`,
        )
      )?.focus();
  }

  /** @param {Profile | null} [profile] */
  function open(profile) {
    close();
    panel.hidden = false;
    apiPreset = null;
    if (!profile) loadApiPresets(client).ready.catch(() => {});
    const type = profile?.type ?? 'claude';
    sheet = openSheet({
      title: profile ? t('settings.accounts.relinkTitle', { name: profile.label }) : t('settings.accounts.add'),
      part: 'account',
      body: [panel, status],
      foot: sheetFoot({
        cancelPart: 'account-cancel',
        save: primary,
        onCancel: () => {
          close();
          say('');
        },
      }),
      // a typed name, code, address or key is asked about before it is thrown away
      guard: () =>
        [
          .../** @type {NodeListOf<HTMLInputElement | HTMLTextAreaElement>} */ (
            panel.querySelectorAll('input:not([type="checkbox"]), textarea')
          ),
        ].some((n) => n.value !== n.defaultValue),
      onClose: () => {
        if (sheet) {
          sheet = null;
          close();
          say('');
        }
      },
    });
    render(type, profile ?? null);
    (nameInput() ?? /** @type {HTMLElement | null} */ (panel.querySelector('[data-part="account-start"]')))?.focus();
    const mine = ++opened; // a switch of provider is still this sheet
    client
      .request('profiles.providers')
      .then((list) => {
        providers = list;
        // redraw only while nothing has been started yet
        if (
          !panel.hidden &&
          mine === opened &&
          !flowId &&
          !signingIn &&
          !(/** @type {HTMLInputElement | null} */ (panel.querySelector('input[type="password"]'))?.value)
        ) {
          const pressed = /** @type {HTMLElement | null} */ (panel.querySelector('[data-part="provider-option"][aria-pressed="true"]'));
          const current = TYPES.find((x) => x === pressed?.dataset.type) ?? type;
          const missing = list.some((x) => x.type === current && !x.installed);
          if (!profile)
            for (const b of /** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll('[data-part="provider-option"]'))) {
              const info = list.find((x) => x.type === b.dataset.type);
              if (info && info.type !== 'api' && !b.querySelector('[data-missing]'))
                b.append(h('span', { 'data-missing': String(!info.installed) }, t(statusKey(info.type, info.installed))));
            }
          if (missing) render(current, profile ?? null);
        }
      })
      .catch(() => {});
  }

  /**
   * @param {Profile} profile
   * @param {(text: string) => void} [report]
   */
  async function remove(profile, report = (text) => say(text, true)) {
    if (
      !(await confirmDialog({
        title: t('accounts.removeTitle', { name: profile.label }),
        message: t(`accounts.confirmRemove.${profile.type}`, { name: profile.label }),
        confirmLabel: t('settings.accounts.remove'),
        danger: true,
      }))
    )
      return false;
    close();
    say('');
    try {
      await client.request('profiles.remove', { id: profile.id });
      say(t('settings.accounts.removed', { name: profile.label }));
      return true;
    } catch (e) {
      report(errText(e));
      return false;
    }
  }

  return { root, admin, addBtn, open, remove, dispose: close };
}
