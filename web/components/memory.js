// Route /memory: text every session of the chosen accounts is told, such as how to write commits.

import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { moveId } from '../core/memory.js';
import { emptyState, iconAction, listRow, moreAction, pageShell, primaryAction, rowList } from '../core/page.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { dirtyGuard, field, openSheet, sheetFoot } from '../core/sheet.js';
import { h, t } from '../core/ui.js';
import { scopeField, scopeLine } from './scope-field.js';

/** @type {View} */
export function memoryView(_params, outlet, ctx) {
  const { client, state } = ctx;
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'memory-error' });
  const listBox = rowList('memory-list', h('p', { class: 'ez-faint' }, t('common.loading')));
  const page = pageShell(ctx, {
    key: 'memory',
    title: t('nav.memory'),
    lead: t('memory.lead'),
    actions: [primaryAction('memory-new', t('memory.new'), () => openForm(null))],
  });
  page.append(err, h('section', { 'data-part': 'page-section', 'data-section': 'memory' }, listBox));
  outlet.append(page);

  /** @param {unknown} e */
  const fail = (e) => {
    err.textContent = errText(e);
  };
  const blocks = () => state.get().memory ?? [];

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
    controlIn(listBox, 'data-memory', b.id, 'memory-menu')?.focus();
  }

  /** @param {MemoryBlock} b */
  async function remove(b) {
    const sure = await confirmDialog({
      title: t('memory.deleteTitle'),
      message: t('memory.confirmDelete', { title: b.title }),
      confirmLabel: t('memory.delete'),
      danger: true,
    });
    if (!sure) return false;
    await client.request('memory.delete', { id: b.id });
    return true;
  }

  /** @type {[MemoryBlock[] | null, Profile[]] | null} what is on screen: other state changes leave the list alone */
  let shown = null;
  function render() {
    const { memory: list, profiles } = state.get();
    if (!list || (shown && shown[0] === list && shown[1] === profiles)) return;
    shown = [list, profiles];
    if (!list.length) {
      listBox.replaceChildren(
        emptyState(t('memory.empty'), {
          key: 'memory',
          action: { part: 'memory-empty-new', label: t('memory.new'), onclick: () => openForm(null) },
        }),
      );
      return;
    }
    keepFocus(listBox, 'data-memory', () => draw(list));
  }

  /** @param {MemoryBlock[]} list */
  function draw(list) {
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
        return listRow({
          part: 'memory-item',
          attrs: { 'data-memory': b.id, 'data-enabled': String(b.enabled) },
          lead: toggle,
          title: h('strong', { 'data-part': 'memory-title' }, b.title),
          detail: h('p', { 'data-part': 'memory-text', title: b.text }, b.text),
          meta: h('p', {}, scopeLine('memory', b.scope, state.get().profiles)),
          actions: [
            iconAction('memory-edit', 'edit', `${t('memory.edit')}: ${b.title}`, () => openForm(b)),
            moreAction('memory-menu', `${t('memory.actions')}: ${b.title}`, () => [
              { label: t('memory.up'), disabled: i === 0, onSelect: () => move(b, -1) },
              { label: t('memory.down'), disabled: i === list.length - 1, onSelect: () => move(b, 1) },
              { separator: true },
              {
                label: t('memory.delete'),
                danger: true,
                onSelect: () =>
                  remove(b)
                    .then((gone) => {
                      if (!gone) controlIn(listBox, 'data-memory', b.id, 'memory-menu')?.focus();
                    })
                    .catch(fail),
              },
            ]),
          ],
        });
      }),
    );
  }

  /** @param {MemoryBlock | null} b null makes a new one */
  function openForm(b) {
    err.textContent = '';
    const title = h('input', {
      class: 'ez-input',
      id: 'mem-title',
      'data-part': 'memory-title-input',
      value: b?.title ?? '',
      required: true,
      maxlength: 200,
      placeholder: t('memory.f.titlePlaceholder'),
    });
    const text = h(
      'textarea',
      {
        class: 'ez-textarea',
        id: 'mem-text',
        'data-part': 'memory-text-input',
        rows: 10,
        required: true,
        maxlength: 10000,
        placeholder: t('memory.f.textPlaceholder'),
      },
      b?.text ?? '',
    );
    const enabled = h('input', {
      class: 'ez-switch',
      type: 'checkbox',
      role: 'switch',
      'data-part': 'memory-enabled-input',
      checked: b?.enabled ?? true,
    });
    const scope = scopeField('memory', state.get().profiles, b?.scope);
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
              try {
                if (await remove(b)) sheet.close();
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
        field(t('memory.f.text'), text),
        scope.node,
        h('label', { class: 'ez-check', 'data-part': 'memory-enabled' }, enabled, t('memory.f.enabled')),
        ferr,
      ],
      foot: sheetFoot({ remove: del, cancelPart: 'memory-cancel', save, onCancel: () => sheet.close() }),
      onClose: () => (b ? controlIn(listBox, 'data-memory', b.id, 'memory-edit') : null)?.focus(),
      onSubmit: async () => {
        ferr.textContent = '';
        const picked = scope.value();
        if (!picked) {
          ferr.textContent = t('memory.pickAccount');
          return;
        }
        const body = { title: title.value.trim(), text: text.value, enabled: enabled.checked, scope: picked };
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
