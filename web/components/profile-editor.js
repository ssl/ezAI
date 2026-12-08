// Per-account settings: name, extra directories, for Claude the env vars and MCP status, for an API account its address and key.
import { loadApiPresets } from '../core/accounts-data.js';
import { errText } from '../core/errors.js';
import { h, t } from '../core/ui.js';
import { mcpStatusText } from './session/util.js';

/** @typedef {{ baseUrl?: string, codeBaseUrl?: string, wireApi?: CodexWireApi, models?: string[] }} ApiUpdate */

/**
 * @param {ViewContext} ctx
 * @param {Profile} p
 * @returns {HTMLDivElement}
 */
export function profileEditor(ctx, p) {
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
  /** @param {HTMLElement} box */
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
          try {
            /** @type {{ id: string, label: string, additionalDirectories: string[], env?: Record<string, string> } & ApiUpdate} */
            const body = {
              id: p.id,
              label: label.value.trim() || p.label,
              additionalDirectories: dirs.value
                .split('\n')
                .map((x) => x.trim())
                .filter(Boolean),
            };
            if (isClaude) body.env = parseEnv(env.value);
            if (api) Object.assign(body, api.value());
            const next = await client.request('profiles.update', body);
            state.set({ profiles: state.get().profiles.map((x) => (x.id === next.id ? next : x)) });
            msg.textContent = t('settings.profile.saved');
          } catch (e) {
            msg.className = 'ez-error';
            msg.textContent = errText(e);
          }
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
    const fld = (title, node, hint, wide) =>
      h(
        'div',
        { 'data-part': 'profile-field', ...(wide ? { 'data-wide': '' } : {}) },
        h('label', { class: 'ez-label', for: node.id }, title),
        node,
        hint ? h('p', { class: 'ez-faint', style: { margin: '2px 0 0', fontSize: 'var(--ez-fs-sm)' } }, hint) : null,
      );
    const mcp = h('div', { 'data-part': 'profile-mcp', role: 'group', 'aria-label': t('settings.profile.mcp') });
    box.append(
      ...[
        fld(t('settings.profile.label'), label),
        ...(api?.nodes(fld) ?? []),
        isClaude ? fld(t('settings.profile.env'), env, t('settings.profile.envHint')) : null,
        fld(t('settings.profile.dirs'), dirs, t('settings.profile.dirsHint'), !isClaude),
        isClaude
          ? h('div', { 'data-part': 'profile-field', 'data-wide': '' }, h('span', { class: 'ez-label' }, t('settings.profile.mcp')), mcp)
          : null,
        h('div', { 'data-part': 'profile-actions' }, saveBtn, msg),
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
    const keyBox = h('div', { 'data-part': 'api-key-replace', role: 'group', 'aria-label': t('accounts.api.key') });
    fillKey(keyBox, fid, p.api?.keyStored ?? p.hasSecret);
    return {
      /** @param {(title: string, node: HTMLElement, hint?: string, wide?: boolean) => HTMLElement} fld */
      nodes: (fld) =>
        [
          fld(t('accounts.api.baseUrl'), baseUrl, undefined, true),
          codeBaseUrl ? fld(t('accounts.api.codeBaseUrl'), codeBaseUrl, t('accounts.api.codeBaseUrlHint'), true) : null,
          fld(t('accounts.api.manual'), manual, t('accounts.api.manualHint'), true),
          h('div', { 'data-part': 'profile-field', 'data-wide': '' }, h('span', { class: 'ez-label' }, t('accounts.api.key')), keyBox),
        ].filter((n) => n !== null),
      /** @returns {ApiUpdate} only what changed, so an untouched address is not checked again */
      value() {
        /** @type {ApiUpdate} */
        const out = {
          models: manual.value
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
        };
        if (baseUrl.value.trim() !== cur.baseUrl) out.baseUrl = baseUrl.value.trim();
        if (codeBaseUrl && codeBaseUrl.value.trim() !== cur.codeBaseUrl) out.codeBaseUrl = codeBaseUrl.value.trim();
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

  const node = h('div', { 'data-part': 'profile-editor' });
  build(node);
  return node;
}
