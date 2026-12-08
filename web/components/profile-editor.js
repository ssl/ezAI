// Per-account settings: name, extra directories, and for Claude the env vars and MCP status.
import { errText } from '../core/errors.js';
import { h, t } from '../core/ui.js';
import { mcpStatusText } from './session/util.js';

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
            /** @type {{ id: string, label: string, additionalDirectories: string[], env?: Record<string, string> }} */
            const body = {
              id: p.id,
              label: label.value.trim() || p.label,
              additionalDirectories: dirs.value
                .split('\n')
                .map((x) => x.trim())
                .filter(Boolean),
            };
            if (isClaude) body.env = parseEnv(env.value);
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
  const node = h('div', { 'data-part': 'profile-editor' });
  build(node);
  return node;
}
