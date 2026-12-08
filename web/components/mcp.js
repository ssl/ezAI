// Route /mcp: MCP servers the code sessions of the chosen accounts get, next to the ones of the account's own settings.

import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { emptyState, iconAction, joinMeta, listRow, moreAction, pageShell, primaryAction, rowList } from '../core/page.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { selectField } from '../core/select.js';
import { dirtyGuard, field, openSheet, sheetFoot } from '../core/sheet.js';
import { h, icon, t } from '../core/ui.js';
import { scopeField, scopeLine } from './scope-field.js';

/** @type {Record<McpServer['transport'], string>} */
const TRANSPORTS = { stdio: 'mcp.t.stdio', http: 'mcp.t.http', sse: 'mcp.t.sse' };

/**
 * Rows of a name and a secret value. A stored value is never sent to the app: its field stays empty and says so, and an
 * empty field keeps it.
 * @param {{ part: string, names: string[], namePlaceholder: string, addLabel: string }} o
 */
function secretRows({ part, names, namePlaceholder, addLabel }) {
  const list = h('div', { 'data-part': 'mcp-vars', 'data-vars': part });
  /** @param {string} name @param {boolean} stored */
  const add = (name, stored) => {
    const key = h('input', {
      class: 'ez-input ez-mono',
      'data-part': 'mcp-var-name',
      value: name,
      placeholder: namePlaceholder,
      'aria-label': namePlaceholder,
      autocomplete: 'off',
      spellcheck: false,
    });
    const value = h('input', {
      class: 'ez-input',
      type: 'password',
      'data-part': 'mcp-var-value',
      'data-stored': stored ? '' : null,
      placeholder: stored ? t('mcp.stored') : t('mcp.value'),
      'aria-label': `${t('mcp.value')}${name ? `: ${name}` : ''}`,
      autocomplete: 'new-password',
    });
    const row = h(
      'div',
      { 'data-part': 'mcp-var' },
      key,
      value,
      h(
        'button',
        {
          class: 'ez-btn',
          'data-variant': 'ghost',
          'data-size': 'icon',
          type: 'button',
          'data-part': 'mcp-var-remove',
          'aria-label': t('mcp.remove'),
          title: t('mcp.remove'),
          onclick: () => row.remove(),
        },
        icon('x'),
      ),
    );
    list.append(row);
    return key;
  };
  for (const n of names) add(n, true);
  const more = h(
    'button',
    {
      class: 'ez-btn',
      'data-variant': 'ghost',
      type: 'button',
      'data-part': 'mcp-var-add',
      onclick: () => add('', false).focus(),
    },
    icon('plus'),
    addLabel,
  );
  return {
    el: h('div', { 'data-part': 'mcp-vars-field' }, list, more),
    /**
     * What the daemon takes: a new value, or null to keep a stored one. A row without a name is left out.
     * @returns {Record<string, string | null> | string} a message when a new row has no value
     */
    read() {
      /** @type {Record<string, string | null>} */
      const out = {};
      for (const row of list.querySelectorAll('[data-part="mcp-var"]')) {
        const key = /** @type {HTMLInputElement} */ (row.querySelector('[data-part="mcp-var-name"]'));
        const value = /** @type {HTMLInputElement} */ (row.querySelector('[data-part="mcp-var-value"]'));
        const name = key.value.trim();
        if (!name) continue;
        // a stored value goes with its name: a renamed row needs a value again
        const keeps = value.hasAttribute('data-stored') && name === key.defaultValue;
        if (!value.value && !keeps) return t('mcp.needValue', { name });
        out[name] = value.value || null;
      }
      return out;
    },
  };
}

/** @type {View} */
export function mcpView(_params, outlet, ctx) {
  const { client, state } = ctx;
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'mcp-error' });
  const listBox = rowList('mcp-list', h('p', { class: 'ez-faint' }, t('common.loading')));
  const page = pageShell(ctx, {
    key: 'mcp',
    title: t('nav.mcp'),
    lead: t('mcp.lead'),
    actions: [primaryAction('mcp-new', t('mcp.new'), () => openForm(null))],
  });
  page.append(err, h('section', { 'data-part': 'page-section', 'data-section': 'mcp' }, listBox));
  outlet.append(page);

  /** @type {McpServer[] | null} */
  let servers = null;
  /** @type {Map<string, McpTestResult | 'running'>} the last check of each server, kept while the page is open */
  const tests = new Map();
  /** @param {unknown} e */
  const fail = (e) => {
    err.textContent = errText(e);
  };
  /** @param {McpServer} s */
  const target = (s) => (s.transport === 'stdio' ? [s.command, ...(s.args ?? [])].join(' ') : (s.url ?? ''));

  /** @param {McpServer} s */
  function testNode(s) {
    const r = tests.get(s.id);
    if (!r) return null;
    if (r === 'running') return h('p', { 'data-part': 'mcp-test', 'data-state': 'running', role: 'status' }, t('mcp.testing'));
    if (!r.ok)
      return h('p', { 'data-part': 'mcp-test', 'data-state': 'failed', role: 'status' }, t('mcp.testFailed', { error: r.error ?? '' }));
    return h(
      'div',
      { 'data-part': 'mcp-test', 'data-state': 'ok', role: 'status' },
      h('p', {}, r.tools.length ? t('mcp.tools', { n: r.tools.length }) : t('mcp.noTools')),
      r.tools.length
        ? h(
            'ul',
            { 'data-part': 'mcp-tools' },
            r.tools.map((tool) =>
              h(
                'li',
                { 'data-part': 'mcp-tool' },
                h('code', { class: 'ez-mono' }, tool.name),
                tool.description ? h('span', {}, tool.description) : null,
              ),
            ),
          )
        : null,
    );
  }

  /** @param {McpServer} s */
  async function runTest(s) {
    tests.set(s.id, 'running');
    draw();
    try {
      tests.set(s.id, await client.request('mcp.test', { id: s.id }));
    } catch (e) {
      tests.set(s.id, { ok: false, error: errText(e), tools: [] });
    }
    draw();
  }

  /** @param {McpServer} s */
  async function remove(s) {
    const sure = await confirmDialog({
      title: t('mcp.deleteTitle'),
      message: t('mcp.confirmDelete', { name: s.name }),
      confirmLabel: t('mcp.delete'),
      danger: true,
    });
    if (!sure) return false;
    await client.request('mcp.delete', { id: s.id });
    return true;
  }

  /** @type {[McpServer[], Profile[]] | null} */
  let shown = null;
  function render() {
    const { profiles } = state.get();
    if (!servers || (shown && shown[0] === servers && shown[1] === profiles)) return;
    shown = [servers, profiles];
    draw();
  }

  function draw() {
    const list = servers;
    if (!list) return;
    if (!list.length) {
      listBox.replaceChildren(
        emptyState(t('mcp.empty'), { key: 'mcp', action: { part: 'mcp-empty-new', label: t('mcp.new'), onclick: () => openForm(null) } }),
      );
      return;
    }
    keepFocus(listBox, 'data-mcp', () => listBox.replaceChildren(...list.map(item)));
  }

  /** @param {McpServer} s */
  function item(s) {
    const toggle = h('input', {
      class: 'ez-switch',
      type: 'checkbox',
      role: 'switch',
      'data-part': 'mcp-toggle',
      'aria-label': `${t('mcp.enabled')}: ${s.name}`,
      checked: s.enabled,
      onchange: async () => {
        try {
          await client.request('mcp.update', { id: s.id, enabled: toggle.checked });
        } catch (e) {
          toggle.checked = !toggle.checked;
          fail(e);
        }
      },
    });
    const secrets = (s.transport === 'stdio' ? s.env : s.headers) ?? [];
    return listRow({
      part: 'mcp-item',
      attrs: { 'data-mcp': s.id, 'data-enabled': String(s.enabled) },
      lead: toggle,
      title: h(
        'span',
        {},
        h('strong', { 'data-part': 'mcp-name' }, s.name),
        h('span', { class: 'ez-badge', 'data-part': 'mcp-transport' }, t(TRANSPORTS[s.transport])),
      ),
      detail: h('code', { class: 'ez-mono', 'data-part': 'mcp-target', title: target(s) }, target(s)),
      meta: h(
        'p',
        {},
        joinMeta([
          scopeLine('mcp', s.scope, state.get().profiles),
          secrets.length
            ? h(
                'span',
                { 'data-part': 'mcp-secrets' },
                t(s.transport === 'stdio' ? 'mcp.storedEnv' : 'mcp.storedHeaders', { names: secrets.join(', ') }),
              )
            : null,
        ]),
      ),
      actions: [
        h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'ghost',
            type: 'button',
            'data-part': 'mcp-test-run',
            disabled: tests.get(s.id) === 'running',
            onclick: () => runTest(s),
          },
          t('mcp.test'),
        ),
        iconAction('mcp-edit', 'edit', `${t('mcp.edit')}: ${s.name}`, () => openForm(s)),
        moreAction('mcp-menu', `${t('mcp.actions')}: ${s.name}`, () => [
          {
            label: t('mcp.delete'),
            danger: true,
            onSelect: () =>
              remove(s)
                .then((gone) => {
                  if (!gone) controlIn(listBox, 'data-mcp', s.id, 'mcp-menu')?.focus();
                })
                .catch(fail),
          },
        ]),
      ],
      extra: testNode(s),
    });
  }

  /** @param {McpServer | null} s null makes a new one */
  function openForm(s) {
    err.textContent = '';
    const name = h('input', {
      class: 'ez-input ez-mono',
      id: 'mcp-name',
      'data-part': 'mcp-name-input',
      value: s?.name ?? '',
      required: true,
      maxlength: 64,
      pattern: '[A-Za-z0-9_\\-]+',
      placeholder: t('mcp.f.namePlaceholder'),
      autocomplete: 'off',
      spellcheck: false,
    });
    const transport = selectField({
      id: 'mcp-transport',
      'data-part': 'mcp-transport-input',
      value: s?.transport ?? 'stdio',
      options: Object.entries(TRANSPORTS).map(([value, key]) => ({ value, label: t(key) })),
      onchange: () => paint(),
    });
    const command = h('input', {
      class: 'ez-input ez-mono',
      id: 'mcp-command',
      'data-part': 'mcp-command-input',
      value: s?.command ?? '',
      placeholder: 'npx',
      autocomplete: 'off',
      spellcheck: false,
    });
    const args = h(
      'textarea',
      {
        class: 'ez-textarea ez-mono',
        id: 'mcp-args',
        'data-part': 'mcp-args-input',
        rows: 3,
        placeholder: t('mcp.f.argsPlaceholder'),
        spellcheck: false,
      },
      (s?.args ?? []).join('\n'),
    );
    const url = h('input', {
      class: 'ez-input ez-mono',
      id: 'mcp-url',
      type: 'url',
      'data-part': 'mcp-url-input',
      value: s?.url ?? '',
      placeholder: 'https://example.com/mcp',
      autocomplete: 'off',
    });
    const env = secretRows({
      part: 'env',
      names: s?.transport === 'stdio' ? (s.env ?? []) : [],
      namePlaceholder: t('mcp.f.envName'),
      addLabel: t('mcp.f.addEnv'),
    });
    const headers = secretRows({
      part: 'headers',
      names: s && s.transport !== 'stdio' ? (s.headers ?? []) : [],
      namePlaceholder: t('mcp.f.headerName'),
      addLabel: t('mcp.f.addHeader'),
    });
    const local = h(
      'div',
      { 'data-part': 'mcp-fields', 'data-transport': 'stdio' },
      field(t('mcp.f.command'), command),
      field(t('mcp.f.args'), args, { hint: t('mcp.f.argsHint') }),
      h(
        'div',
        { 'data-part': 'field' },
        h('span', { class: 'ez-label' }, t('mcp.f.env')),
        env.el,
        h('p', { 'data-part': 'field-hint' }, t('mcp.f.secretHint')),
      ),
    );
    const remote = h(
      'div',
      { 'data-part': 'mcp-fields', 'data-transport': 'remote' },
      field(t('mcp.f.url'), url),
      h(
        'div',
        { 'data-part': 'field' },
        h('span', { class: 'ez-label' }, t('mcp.f.headers')),
        headers.el,
        h('p', { 'data-part': 'field-hint' }, t('mcp.f.secretHint')),
      ),
    );
    const paint = () => {
      const isLocal = transport.value === 'stdio';
      local.hidden = !isLocal;
      remote.hidden = isLocal;
      command.required = isLocal;
      url.required = !isLocal;
    };
    paint();
    const enabled = h('input', {
      class: 'ez-switch',
      type: 'checkbox',
      role: 'switch',
      'data-part': 'mcp-enabled-input',
      checked: s?.enabled ?? true,
    });
    const scope = scopeField('mcp', state.get().profiles, s?.scope);
    const ferr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sheet-msg' });
    const save = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': 'mcp-save' },
      t(s ? 'common.save' : 'mcp.create'),
    );
    const del = s
      ? h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'danger',
            type: 'button',
            'data-part': 'mcp-delete',
            onclick: async () => {
              try {
                if (await remove(s)) sheet.close();
              } catch (e) {
                ferr.textContent = errText(e);
              }
            },
          },
          t('mcp.delete'),
        )
      : null;
    let guard = () => false;
    const sheet = openSheet({
      title: s ? t('mcp.editTitle') : t('mcp.newTitle'),
      part: 'mcp',
      formPart: 'mcp-form',
      guard: () => guard(),
      body: [
        field(t('mcp.f.name'), name, { hint: t('mcp.f.nameHint') }),
        field(t('mcp.f.transport'), transport),
        local,
        remote,
        scope.node,
        h('label', { class: 'ez-check', 'data-part': 'mcp-enabled' }, enabled, t('mcp.f.enabled')),
        ferr,
      ],
      foot: sheetFoot({ remove: del, cancelPart: 'mcp-cancel', save, onCancel: () => sheet.close() }),
      onClose: () => (s ? controlIn(listBox, 'data-mcp', s.id, 'mcp-edit') : null)?.focus(),
      onSubmit: async () => {
        ferr.textContent = '';
        const picked = scope.value();
        if (!picked) {
          ferr.textContent = t('memory.pickAccount');
          return;
        }
        const isLocal = transport.value === 'stdio';
        const secrets = (isLocal ? env : headers).read();
        if (typeof secrets === 'string') {
          ferr.textContent = secrets;
          return;
        }
        const body = {
          name: name.value.trim(),
          transport: transport.value,
          ...(isLocal
            ? {
                command: command.value.trim(),
                args: args.value
                  .split('\n')
                  .map((a) => a.trim())
                  .filter(Boolean),
                env: secrets,
              }
            : { url: url.value.trim(), headers: secrets }),
          enabled: enabled.checked,
          scope: picked,
        };
        save.disabled = true;
        try {
          if (s) {
            await client.request('mcp.update', { id: s.id, ...body });
            tests.delete(s.id);
          } else await client.request('mcp.create', body);
          sheet.close();
        } catch (e) {
          save.disabled = false;
          ferr.textContent = errText(e);
        }
      },
    });
    guard = dirtyGuard(sheet.body);
  }

  const offList = client.on('mcp.updated', (e) => {
    servers = e.servers;
    render();
  });
  const offState = state.subscribe(render);
  client
    .request('mcp.list')
    .then((list) => {
      servers = list;
      render();
    })
    .catch(fail);
  return () => {
    offList();
    offState();
  };
}
