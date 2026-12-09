// Route /memory: text every session of the chosen accounts is told, such as how to write commits.

import { errText } from '../core/errors.js';
import { moveId } from '../core/memory.js';
import {
  emptyState,
  iconAction,
  listRow,
  moreAction,
  pageError,
  pageShell,
  primaryAction,
  removeItem,
  rowList,
  rowSwitch,
  switchShows,
} from '../core/page.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { confirmRemove, editSheet, field } from '../core/sheet.js';
import { h, t } from '../core/ui.js';
import { scopeField, scopeLine } from './scope-field.js';

/** @type {View} */
export function memoryView(_params, outlet, ctx) {
  const { client, state } = ctx;
  const err = pageError();
  const listBox = rowList('memory-list', h('p', { class: 'ez-faint' }, t('common.loading')));
  const page = pageShell(ctx, {
    key: 'memory',
    title: t('nav.memory'),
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
   * @param {string} id
   * @param {string} part
   */
  const control = (id, part) => controlIn(listBox, 'data-memory', id, part);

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
    control(b.id, 'memory-menu')?.focus();
  }

  /** @param {MemoryBlock} b */
  const remove = (b) =>
    confirmRemove({
      title: t('memory.deleteTitle'),
      message: t('memory.confirmDelete', { title: b.title }),
      label: t('memory.delete'),
      request: () => client.request('memory.delete', { id: b.id }),
    });

  /** @type {[MemoryBlock[] | null, Profile[]] | null} what is on screen: other state changes leave the list alone */
  let shown = null;
  function render() {
    const { memory: list, profiles } = state.get();
    if (!list || (shown && shown[0] === list && shown[1] === profiles)) return;
    shown = [list, profiles];
    if (!list.length) {
      listBox.replaceChildren(emptyState(t('memory.empty'), { key: 'memory' }));
      return;
    }
    keepFocus(listBox, 'data-memory', () => draw(list));
  }

  /** @param {MemoryBlock[]} list */
  function draw(list) {
    listBox.replaceChildren(
      ...list.map((b, i) =>
        listRow({
          part: 'memory-item',
          attrs: { 'data-memory': b.id, 'data-enabled': String(b.enabled) },
          lead: rowSwitch({
            part: 'memory-toggle',
            label: `${t('memory.enabled')}: ${b.title}`,
            checked: b.enabled,
            toggle: (enabled) => client.request('memory.update', { id: b.id, enabled }),
            fail,
          }),
          title: h('strong', { 'data-part': 'memory-title' }, b.title),
          detail: h('p', { 'data-part': 'memory-text', title: b.text }, b.text),
          meta: h('p', {}, scopeLine('memory', b.scope, state.get().profiles)),
          actions: [
            iconAction('memory-edit', 'edit', `${t('memory.edit')}: ${b.title}`, () => openForm(b)),
            moreAction('memory-menu', `${t('memory.actions')}: ${b.title}`, () => [
              { label: t('memory.up'), disabled: i === 0, onSelect: () => move(b, -1) },
              { label: t('memory.down'), disabled: i === list.length - 1, onSelect: () => move(b, 1) },
              { separator: true },
              removeItem(
                t('memory.delete'),
                () => remove(b),
                () => control(b.id, 'memory-menu'),
                fail,
              ),
            ]),
          ],
        }),
      ),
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
    editSheet({
      part: 'memory',
      parts: {
        form: 'memory-form',
        save: 'memory-save',
        cancel: 'memory-cancel',
        remove: 'memory-delete',
        enabled: 'memory-enabled-input',
      },
      title: b ? t('memory.editTitle') : t('memory.newTitle'),
      saveLabel: t(b ? 'common.save' : 'memory.create'),
      body: [field(t('memory.f.title'), title), field(t('memory.f.text'), text)],
      scope: scopeField('memory', state.get().profiles, b?.scope),
      enabled: { label: t('memory.f.enabled'), checked: b ? switchShows(control(b.id, 'memory-toggle'), b.enabled) : true },
      remove: b ? { label: t('memory.delete'), run: () => remove(b) } : undefined,
      refocus: () => (b ? control(b.id, 'memory-edit') : null),
      submit: ({ scope, enabled }) => {
        const body = { title: title.value.trim(), text: text.value, enabled, scope };
        return b ? client.request('memory.update', { id: b.id, ...body }) : client.request('memory.create', body);
      },
    });
  }

  const off = state.subscribe(render);
  let updated = false; // a memory.updated event is newer than the list reply
  const offUpdated = client.on('memory.updated', () => {
    updated = true;
  });
  // the list in the state may be older than this page: ask once
  client
    .request('memory.list')
    .then((memory) => updated || state.set({ memory }))
    .catch(fail);
  render();
  return () => {
    off();
    offUpdated();
  };
}
