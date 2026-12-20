// Per-account settings: name, extra directories, for Claude the env vars and MCP status, for an API account its address and key.
import { loadApiPresets } from '../core/accounts-data.js';
import { errText } from '../core/errors.js';
import { selectField } from '../core/select.js';
import { field } from '../core/sheet.js';
import { h, t } from '../core/ui.js';
import { mcpStatusText } from './session/util.js';

/**
 * @typedef {{ baseUrl?: string, codeBaseUrl?: string, wireApi?: CodexWireApi, codeProtocol?: ApiProtocol | 'none', models?: string[], images?: boolean | null, thinking?: boolean }} ApiUpdate
 */

/**
 * The engine of code sessions on a local or custom OpenAI-compatible server, with a line saying what the last test found.
 * `auto` (add form only) leaves the choice to the test the daemon runs when the account is added.
 * @param {(key: string) => string} fid
 * @param {'auto' | ApiProtocol | 'none'} value
 * @param {boolean} withAuto
 */
export function codeEngineField(fid, value, withAuto) {
  /** @type {Array<'auto' | ApiProtocol | 'none'>} */
  const values = withAuto ? ['auto', 'openai', 'anthropic', 'none'] : ['openai', 'anthropic', 'none'];
  const select = selectField({
    id: fid('code-engine'),
    'data-part': 'api-code-engine',
    'aria-label': t('accounts.api.codeEngine'),
    options: values.map((v) => ({ value: v, label: t(`accounts.api.codeEngines.${v}`) })),
    value,
  });
  const found = h('p', { class: 'ez-faint', 'data-part': 'api-code-found', 'aria-live': 'polite' });
  return {
    select,
    found,
    /**
     * Shows a test's result and picks the engine it found; null: there was no model to test with.
     * @param {ApiCodeCheck | null} check
     */
    show(check) {
      found.className = 'ez-faint';
      if (!check) {
        found.textContent = t('accounts.api.codeNoModel');
        return;
      }
      select.value = check.codeProtocol ?? 'none';
      found.textContent = check.codeProtocol
        ? t('accounts.api.codeFound', { engine: t(`accounts.api.codeEngines.${check.codeProtocol}`) })
        : t('accounts.api.codeNone', { detail: check.detail ?? '' });
    },
    /** @param {string} text */
    error(text) {
      found.className = 'ez-error';
      found.textContent = text;
    },
    /** @returns {ApiProtocol | 'none' | undefined} undefined: left to the test */
    value: () => (select.value === 'auto' ? undefined : /** @type {ApiProtocol | 'none'} */ (select.value)),
  };
}

/**
 * Images and thinking of an API account, in the add form and the editor. Thinking only shows where the server can switch it off
 * (`showThinking`), and is only sent then.
 * @param {(key: string) => string} fid
 * @param {{ images?: boolean, thinking?: boolean }} cur
 * @param {boolean} thinkingSwitch
 */
export function apiChoiceFields(fid, cur, thinkingSwitch) {
  /**
   * @param {string} key
   * @param {string} title
   * @param {Array<[string, string]>} options value and label
   * @param {string} value
   */
  const pick = (key, title, options, value) =>
    selectField({
      id: fid(key),
      'data-part': `api-${key}`,
      'aria-label': title,
      options: options.map(([v, label]) => ({ value: v, label })),
      value,
    });
  const images = pick(
    'images',
    t('accounts.api.images'),
    [
      ['auto', t('accounts.api.imagesAuto')],
      ['yes', t('accounts.api.imagesYes')],
      ['no', t('accounts.api.imagesNo')],
    ],
    cur.images === undefined ? 'auto' : cur.images ? 'yes' : 'no',
  );
  const thinking = pick(
    'thinking',
    t('accounts.api.thinking'),
    [
      ['on', t('accounts.api.thinkingOn')],
      ['off', t('accounts.api.thinkingOff')],
    ],
    cur.thinking === false ? 'off' : 'on',
  );
  const thinkingField = field(t('accounts.api.thinking'), thinking, { hint: t('accounts.api.thinkingHint') });
  thinkingField.hidden = !thinkingSwitch;
  return {
    nodes: [field(t('accounts.api.images'), images, { hint: t('accounts.api.imagesHint') }), thinkingField],
    /** @param {boolean} show */
    showThinking: (show) => {
      thinkingField.hidden = !show;
    },
    /** @returns {{ images: boolean | null, thinking?: boolean }} null: as the model list says */
    value: () => ({
      images: images.value === 'auto' ? null : images.value === 'yes',
      ...(thinkingField.hidden ? {} : { thinking: thinking.value === 'on' }),
    }),
  };
}

/**
 * @param {ViewContext} ctx
 * @param {Profile} p
 * @param {{ onSaved?: () => void }} [options] `onSaved` runs after a save went through
 * @returns {{ el: HTMLDivElement, save: HTMLButtonElement }} the fields, and Save for the sheet's foot
 */
export function profileEditor(ctx, p, { onSaved } = {}) {
  const { client, state } = ctx;
  /** @param {string} text KEY=value lines */
  const parseEnv = (text) => {
    /** @type {Record<string, string>} */
    const env = {};
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i < 1) throw new Error(t('settings.profile.envInvalid', { line }));
      env[line.slice(0, i).trim()] = line.slice(i + 1);
    }
    return env;
  };
  /**
   * @param {HTMLElement} box
   * @returns {HTMLButtonElement} Save
   */
  function build(box) {
    const isClaude = p.type === 'claude';
    /** @param {string} key ids are per account, so two editors never share one */
    const fid = (key) => `pf-${p.id}-${key}`;
    const label = h('input', { class: 'ez-input', type: 'text', id: fid('label'), 'data-part': 'profile-label', value: p.label });
    const env = h('textarea', { class: 'ez-textarea', rows: '4', id: fid('env'), 'data-part': 'profile-env', spellcheck: 'false' });
    env.value = Object.entries(p.env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    const dirs = h('textarea', { class: 'ez-textarea', rows: '3', id: fid('dirs'), 'data-part': 'profile-dirs', spellcheck: 'false' });
    dirs.value = (p.additionalDirectories ?? []).join('\n');
    const msg = h('p', { class: 'ez-faint', 'data-part': 'profile-editor-msg', 'aria-live': 'polite' });
    const api = p.type === 'api' && p.api ? apiFields(p.api, fid) : null;
    const daybreak =
      p.type === 'chatgpt'
        ? h('input', { type: 'checkbox', id: fid('daybreak'), 'data-part': 'profile-daybreak', checked: !!p.daybreak })
        : null;
    const saveBtn = h(
      'button',
      {
        class: 'ez-btn',
        'data-variant': 'primary',
        type: 'button',
        'data-part': 'profile-save',
        onclick: async () => {
          msg.className = 'ez-faint';
          msg.textContent = '';
          saveBtn.disabled = true;
          try {
            /** @type {{ id: string, label: string, additionalDirectories: string[], env?: Record<string, string>, daybreak?: boolean } & ApiUpdate} */
            const body = {
              id: p.id,
              label: label.value.trim() || p.label,
              additionalDirectories: dirs.value
                .split('\n')
                .map((x) => x.trim())
                .filter(Boolean),
            };
            if (isClaude) body.env = parseEnv(env.value);
            if (daybreak) body.daybreak = daybreak.checked;
            if (api) Object.assign(body, api.value());
            const next = await client.request('profiles.update', body);
            state.set({ profiles: state.get().profiles.map((x) => (x.id === next.id ? next : x)) });
            msg.textContent = t('settings.profile.saved');
            onSaved?.();
          } catch (e) {
            msg.className = 'ez-error';
            msg.textContent = errText(e);
          }
          saveBtn.disabled = false;
        },
      },
      t('settings.profile.save'),
    );
    /**
     * @param {string} title
     * @param {HTMLElement} node
     * @param {string} [hint]
     * @param {boolean} [wide]
     */
    const fld = (title, node, hint, wide = false) => field(title, node, { hint, wide });
    /**
     * Controls under one name.
     * @param {string} title
     * @param {HTMLElement} node
     */
    const group = (title, node) =>
      h('fieldset', { 'data-part': 'field', 'data-wide': '' }, h('legend', { class: 'ez-label' }, title), node);
    const mcp = h('div', { 'data-part': 'profile-mcp' });
    box.append(
      ...[
        fld(t('settings.profile.label'), label),
        ...(api?.nodes(fld, group) ?? []),
        isClaude ? fld(t('settings.profile.env'), env, t('settings.profile.envHint')) : null,
        fld(t('settings.profile.dirs'), dirs, t('settings.profile.dirsHint'), !isClaude),
        daybreak
          ? fld(
              t('settings.profile.daybreak'),
              h('label', { class: 'ez-check' }, daybreak, t('settings.profile.daybreakOn')),
              t('settings.profile.daybreakHint'),
              true,
            )
          : null,
        isClaude ? group(t('settings.profile.mcp'), mcp) : null,
        h('div', { 'data-part': 'profile-actions' }, msg),
      ].filter((n) => n !== null),
    );
    if (isClaude) {
      mcp.append(h('p', { class: 'ez-faint' }, t('settings.profile.mcpLoading')));
      client
        .request('profiles.mcp', { id: p.id })
        .then((list) => {
          if (!box.isConnected) return;
          mcp.replaceChildren(
            ...(list.length
              ? list.map((m) =>
                  h(
                    'div',
                    { 'data-part': 'mcp-server', 'data-status': m.status },
                    h('strong', {}, m.name),
                    ' ',
                    h(
                      'span',
                      {
                        class: 'ez-badge',
                        'data-tone': m.status === 'connected' ? 'success' : m.status === 'failed' ? 'danger' : 'warning',
                      },
                      mcpStatusText(m.status),
                    ),
                    m.error ? h('span', { class: 'ez-faint' }, ` ${m.error}`) : null,
                  ),
                )
              : [h('p', { class: 'ez-faint', 'data-part': 'mcp-none' }, t('settings.profile.mcpNone'))]),
          );
        })
        .catch((/** @type {RequestError} */ e) => {
          if (box.isConnected)
            mcp.replaceChildren(h('p', { class: 'ez-error' }, t('settings.profile.mcpError', { error: e?.message ?? '' })));
        });
    }
    return saveBtn;
  }
  /**
   * @param {import('../../protocol/index.ts').ApiSettings} cur
   * @param {(key: string) => string} fid
   */
  function apiFields(cur, fid) {
    /**
     * @param {string} key
     * @param {string} part
     * @param {string} value
     */
    const url = (key, part, value) =>
      h('input', { class: 'ez-input', type: 'url', id: fid(key), 'data-part': part, value, spellcheck: 'false', maxlength: '2048' });
    const baseUrl = url('base', 'api-base-url', cur.baseUrl);
    // a provider with its own Anthropic address for code sessions shows both
    const codeBaseUrl =
      cur.codeBaseUrl !== cur.baseUrl || cur.codeProtocol !== cur.protocol ? url('code-base', 'api-code-base-url', cur.codeBaseUrl) : null;
    const manual = h('textarea', {
      class: 'ez-textarea',
      rows: '3',
      id: fid('models'),
      'data-part': 'api-models-manual',
      spellcheck: 'false',
    });
    manual.value = cur.models.join('\n');
    const keyBox = h('div', { 'data-part': 'api-key-replace' });
    fillKey(keyBox, fid, p.api?.keyStored ?? p.hasSecret);
    const presets = loadApiPresets(client);
    /** @param {ApiPreset[] | null} list */
    const canSwitch = (list) => !!list?.find((x) => x.id === cur.preset)?.thinkingSwitch && cur.protocol === 'openai';
    const choices = apiChoiceFields(fid, cur, canSwitch(presets.list));
    /** @param {ApiPreset[] | null} list */
    const canPick = (list) => !!list?.find((x) => x.id === cur.preset)?.codeChoice && cur.protocol === 'openai';
    const engineNow = cur.code === false ? 'none' : cur.codeProtocol;
    const engine = codeEngineField(fid, engineNow, false);
    const test = h(
      'button',
      {
        class: 'ez-btn',
        type: 'button',
        'data-part': 'api-code-test',
        onclick: async () => {
          test.disabled = true;
          engine.found.className = 'ez-faint';
          engine.found.textContent = t('accounts.api.codeTesting');
          try {
            engine.show(await client.request('profiles.checkCode', { id: p.id }));
          } catch (e) {
            engine.error(errText(e));
          }
          test.disabled = false;
        },
      },
      t('accounts.api.codeTest'),
    );
    const engineBox = h(
      'div',
      { 'data-part': 'api-code' },
      h('div', { 'data-part': 'profile-actions' }, engine.select, test),
      engine.found,
    );
    let pickable = canPick(presets.list);
    /** @type {HTMLElement | null} the field around engineBox, once built */
    let engineFld = null;
    const showEngine = (/** @type {boolean} */ show) => {
      pickable = show;
      if (engineFld) engineFld.hidden = !show;
    };
    // whether thinking can be switched and the code engine picked comes with the presets
    if (!presets.list)
      presets.ready
        .then((list) => {
          choices.showThinking(canSwitch(list));
          showEngine(canPick(list));
        })
        .catch(() => {});
    return {
      /**
       * @param {(title: string, node: HTMLElement, hint?: string, wide?: boolean) => HTMLElement} fld
       * @param {(title: string, node: HTMLElement) => HTMLElement} group
       */
      nodes: (fld, group) => {
        engineFld = fld(t('accounts.api.codeEngine'), engineBox, t('accounts.api.codeEngineHint'), true);
        const nodes = [
          fld(t('accounts.api.baseUrl'), baseUrl, undefined, true),
          codeBaseUrl ? fld(t('accounts.api.codeBaseUrl'), codeBaseUrl, undefined, true) : null,
          fld(t('accounts.api.manual'), manual, t('accounts.api.manualHint'), true),
          engineFld,
          ...choices.nodes,
          group(t('accounts.api.key'), keyBox),
        ].filter((n) => n !== null);
        showEngine(pickable);
        return nodes;
      },
      /** @returns {ApiUpdate} the models, images and thinking, and an address only when it changed, so an untouched one is not checked again */
      value() {
        /** @type {ApiUpdate} */
        const out = {
          models: manual.value
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
          ...choices.value(),
        };
        if (baseUrl.value.trim() !== cur.baseUrl) out.baseUrl = baseUrl.value.trim();
        if (codeBaseUrl && codeBaseUrl.value.trim() !== cur.codeBaseUrl) out.codeBaseUrl = codeBaseUrl.value.trim();
        const picked = engine.value();
        if (pickable && picked && picked !== engineNow) out.codeProtocol = picked;
        // Codex speaks only Responses now: an account once set to Chat Completions gets its code sessions back
        const presetWire = loadApiPresets(client).list?.find((x) => x.id === cur.preset)?.wireApi;
        if (cur.wireApi === 'chat' && presetWire && presetWire !== 'chat') out.wireApi = 'responses';
        return out;
      },
    };
  }
  /**
   * The key is never shown: only whether there is one, a field for a new one, and for a provider that needs none a way to drop it.
   * @param {HTMLElement} box
   * @param {(key: string) => string} fid
   * @param {boolean} stored
   * @param {string} [done] what the last change did
   */
  function fillKey(box, fid, stored, done = '') {
    const { client, state } = ctx;
    const presets = loadApiPresets(client);
    const needsKey = presets.list?.find((x) => x.id === p.api?.preset)?.needsKey ?? true;
    const input = h('input', {
      class: 'ez-input',
      type: 'password',
      id: fid('key'),
      'data-part': 'api-key',
      autocomplete: 'off',
      spellcheck: 'false',
      maxlength: '4096',
      'aria-label': t('accounts.api.newKey'),
      placeholder: t('accounts.api.newKey'),
    });
    const note = h('p', { class: 'ez-faint', 'aria-live': 'polite' }, done);
    /** @param {string | null} key */
    const setKey = async (key) => {
      note.className = 'ez-faint';
      note.textContent = '';
      try {
        const next = await client.request('profiles.setApiKey', { id: p.id, key });
        input.value = '';
        state.set({ profiles: state.get().profiles.map((x) => (x.id === next.id ? next : x)) });
        fillKey(box, fid, next.api?.keyStored ?? next.hasSecret, t(key ? 'accounts.api.keySaved' : 'accounts.api.keyRemoved'));
      } catch (e) {
        note.className = 'ez-error';
        note.textContent = errText(e);
      }
    };
    const replace = h(
      'button',
      {
        class: 'ez-btn',
        type: 'button',
        onclick: () => {
          const key = input.value.trim();
          if (!key) return input.focus();
          setKey(key);
        },
      },
      t('accounts.api.replaceKey'),
    );
    const remove =
      needsKey || !stored
        ? null
        : h('button', { class: 'ez-btn', type: 'button', onclick: () => setKey(null) }, t('accounts.api.removeKey'));
    box.replaceChildren(
      h(
        'p',
        { class: 'ez-faint' },
        t(stored ? 'accounts.api.keyStored' : needsKey ? 'accounts.api.keyNone' : 'accounts.api.keyOptionalState'),
      ),
      input,
      h('div', { 'data-part': 'profile-actions' }, replace, remove),
      note,
    );
    if (!presets.list) presets.ready.then(() => box.isConnected && fillKey(box, fid, stored, done)).catch(() => {});
  }

  const el = h('div', { 'data-part': 'profile-editor' });
  return { el, save: build(el) };
}
