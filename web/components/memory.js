// Route /memory: text every session of the chosen accounts is told, such as how to write commits.

import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { moveId, scopeIds } from '../core/memory.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { dirtyGuard, field, openSheet, spacer } from '../core/sheet.js';
import { h, icon, profileColorVar, t } from '../core/ui.js';

/** @type {View} */
export function memoryView(_params, outlet, ctx) {
  const { client, state } = ctx;
  ctx.setHeader(
    t('nav.memory'),
    h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'memory-new', onclick: () => openForm(null) },
      icon('plus'),
      t('memory.new'),
    ),
  );
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'memory-error' });
  const listBox = h('div', { 'data-part': 'memory-list' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  outlet.append(
    h(
      'div',
      { 'data-part': 'page', 'data-page': 'memory' },
      h('p', { 'data-part': 'memory-intro', class: 'ez-muted' }, t('memory.intro')),
      err,
      listBox,
    ),
  );

  /** @param {unknown} e */
  const fail = (e) => {
    err.textContent = errText(e);
  };
  const blocks = () => state.get().memory ?? [];
  /** @param {string} id */
  const profileOf = (id) => state.get().profiles.find((p) => p.id === id);

  /** @param {MemoryBlock} b */
  function scopeNode(b) {
    if (b.scope === 'all') return h('span', { 'data-part': 'memory-scope', 'data-scope': 'all' }, t('memory.allAccounts'));
    if (!b.scope.length)
      return h('span', { class: 'ez-badge', 'data-tone': 'warning', 'data-part': 'memory-scope' }, t('memory.noAccounts'));
    return h(
      'span',
      { 'data-part': 'memory-scope', 'data-scope': 'some' },
      b.scope.map((id) => {
        const p = profileOf(id);
        return h(
          'span',
          { 'data-part': 'memory-scope-account' },
          h('span', { class: 'ez-dot', style: { background: p ? profileColorVar(p.color) : null } }),
          p?.label ?? id,
        );
      }),
    );
  }

  /**
   * @param {MemoryBlock} b
   * @param {number} by
   */
  async function move(b, by) {
    const ids = moveId(
      blocks().map((x) => x.id),
      b.id,
      by,
    );
    if (!ids) return;
    err.textContent = '';
    try {
      state.set({ memory: await client.request('memory.reorder', { ids }) });
    } catch (e) {
      fail(e);
    }
  }

  /** @type {[MemoryBlock[] | null, Profile[]] | null} what is on screen: other state changes leave the list alone */
  let shown = null;
  function render() {
    const { memory: list, profiles } = state.get();
    if (!list || (shown && shown[0] === list && shown[1] === profiles)) return;
    shown = [list, profiles];
    if (!list.length) {
      listBox.replaceChildren(
        h(
          'div',
          { 'data-part': 'page-empty', 'data-empty': 'memory' },
          h('strong', {}, t('memory.emptyTitle')),
          h('p', {}, t('memory.empty')),
          h('pre', { 'data-part': 'memory-example-text' }, `${t('memory.exampleTitle')}\n${t('memory.exampleText')}`),
          h(
            'button',
            {
              class: 'ez-btn',
              type: 'button',
              'data-part': 'memory-example',
              onclick: () => openForm(null, { title: t('memory.exampleTitle'), text: t('memory.exampleText') }),
            },
            t('memory.useExample'),
          ),
        ),
      );
      return;
    }
    keepFocus(listBox, 'data-memory', () => draw(list));
  }

  /** @param {MemoryBlock[]} list */
  function draw(list) {
    /**
     * @param {string} part
     * @param {IconName} name
     * @param {string} label
     * @param {() => void} onclick
     * @param {boolean} [disabled]
     */
    const iconBtn = (part, name, label, onclick, disabled = false) =>
      h(
        'button',
        {
          class: 'ez-btn',
          'data-variant': 'ghost',
          'data-size': 'icon',
          type: 'button',
          'data-part': part,
          'aria-label': label,
          title: label,
          disabled,
          onclick,
        },
        icon(name),
      );
    listBox.replaceChildren(
      ...list.map((b, i) => {
        const toggle = h('input', {
          class: 'ez-switch',
          type: 'checkbox',
          role: 'switch',
          'data-part': 'memory-toggle',
          'aria-label': `${t('memory.enabled')}: ${b.title}`,
          checked: b.enabled,
          onchange: async () => {
            try {
              await client.request('memory.update', { id: b.id, enabled: toggle.checked });
            } catch (e) {
              toggle.checked = !toggle.checked;
              fail(e);
            }
          },
        });
        return h(
          'article',
          { 'data-part': 'memory-item', 'data-memory': b.id, 'data-enabled': String(b.enabled) },
          toggle,
          h(
            'div',
            { 'data-part': 'memory-main' },
            h('div', { 'data-part': 'memory-head' }, h('strong', { 'data-part': 'memory-title' }, b.title), scopeNode(b)),
            h('p', { 'data-part': 'memory-text' }, b.text),
          ),
          h(
            'div',
            { 'data-part': 'row-actions' },
            iconBtn('memory-up', 'up', `${t('memory.up')}: ${b.title}`, () => move(b, -1), i === 0),
            iconBtn('memory-down', 'down', `${t('memory.down')}: ${b.title}`, () => move(b, 1), i === list.length - 1),
            iconBtn('memory-edit', 'edit', `${t('memory.edit')}: ${b.title}`, () => openForm(b)),
          ),
        );
      }),
    );
  }

  /**
   * @param {MemoryBlock | null} b null makes a new one
   * @param {{ title: string, text: string }} [start] what a new one begins with
   */
  function openForm(b, start) {
    err.textContent = '';
    const title = h('input', {
      class: 'ez-input',
      id: 'mem-title',
      'data-part': 'memory-title-input',
      value: b?.title ?? start?.title ?? '',
      required: true,
      maxlength: 200,
      placeholder: t('memory.f.titlePlaceholder'),
    });
    const text = h(
      'textarea',
      { class: 'ez-textarea', id: 'mem-text', 'data-part': 'memory-text-input', rows: 8, required: true, maxlength: 10000 },
      b?.text ?? start?.text ?? '',
    );
    const enabled = h('input', { type: 'checkbox', 'data-part': 'memory-enabled-input', checked: b?.enabled ?? true });
    const profiles = state.get().profiles;
    const current = b ? scopeIds(b.scope, profiles) : 'all';
    /**
     * @param {string} part
     * @param {boolean} checked
     */
    const radio = (part, checked) => h('input', { type: 'radio', name: 'mem-scope', 'data-part': part, checked });
    const all = radio('memory-scope-all', current === 'all');
    const some = radio('memory-scope-some', current !== 'all');
    const boxes = profiles.map((p) =>
      h('input', {
        type: 'checkbox',
        'data-part': 'memory-account',
        'data-profile': p.id,
        checked: current !== 'all' && current.includes(p.id),
      }),
    );
    const accounts = h(
      'div',
      { 'data-part': 'memory-accounts', role: 'group', 'aria-label': t('memory.f.accounts') },
      profiles.map((p, i) =>
        h(
          'label',
          { class: 'ez-check' },
          boxes[i],
          h('span', { class: 'ez-dot', style: { background: profileColorVar(p.color) } }),
          p.label,
        ),
      ),
    );
    const paintScope = () => {
      accounts.hidden = all.checked;
    };
    all.addEventListener('change', paintScope);
    some.addEventListener('change', paintScope);
    paintScope();
    const ferr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sheet-msg' });
    const save = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': 'memory-save' },
      t(b ? 'common.save' : 'memory.create'),
    );
    const del = b
      ? h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'danger',
            type: 'button',
            'data-part': 'memory-delete',
            onclick: async () => {
              const sure = await confirmDialog({
                title: t('memory.deleteTitle'),
                message: t('memory.confirmDelete', { title: b.title }),
                confirmLabel: t('memory.delete'),
                danger: true,
              });
              if (!sure) return;
              try {
                await client.request('memory.delete', { id: b.id });
                sheet.close();
              } catch (e) {
                ferr.textContent = errText(e);
              }
            },
          },
          t('memory.delete'),
        )
      : null;
    let guard = () => false;
    const sheet = openSheet({
      title: b ? t('memory.editTitle') : t('memory.newTitle'),
      part: 'memory',
      formPart: 'memory-form',
      guard: () => guard(),
      body: [
        field(t('memory.f.title'), title),
        field(t('memory.f.text'), text, { hint: t('memory.f.textHint') }),
        h('label', { class: 'ez-check', 'data-part': 'memory-enabled' }, enabled, t('memory.enabled')),
        h(
          'fieldset',
          { 'data-part': 'field', 'data-field': 'scope' },
          h('legend', { class: 'ez-label' }, t('memory.f.accounts')),
          h('label', { class: 'ez-check' }, all, t('memory.allAccounts'), h('span', { class: 'ez-faint' }, t('memory.allHint'))),
          h('label', { class: 'ez-check' }, some, t('memory.someAccounts')),
          accounts,
        ),
        ferr,
      ],
      foot: [
        del,
        spacer(),
        h('button', { class: 'ez-btn', type: 'button', 'data-part': 'memory-cancel', onclick: () => sheet.close() }, t('common.cancel')),
        save,
      ],
      onClose: () => (b ? controlIn(listBox, 'data-memory', b.id, 'memory-edit') : null)?.focus(),
      onSubmit: async () => {
        ferr.textContent = '';
        const chosen = profiles.filter((_, i) => boxes[i]?.checked).map((p) => p.id);
        if (some.checked && !chosen.length) {
          ferr.textContent = t('memory.pickAccount');
          return;
        }
        const body = { title: title.value.trim(), text: text.value, enabled: enabled.checked, scope: all.checked ? 'all' : chosen };
        save.disabled = true;
        try {
          if (b) await client.request('memory.update', { id: b.id, ...body });
          else await client.request('memory.create', body);
          sheet.close();
        } catch (e) {
          save.disabled = false;
          ferr.textContent = errText(e);
        }
      },
    });
    guard = dirtyGuard(sheet.body);
  }

  const off = state.subscribe(render);
  // the list in the state may be older than this page: ask once
  client
    .request('memory.list')
    .then((memory) => state.set({ memory }))
    .catch(fail);
  render();
  return () => {
    off();
  };
}
