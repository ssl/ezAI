// Route /prompts: saved prompts, called with /name in the composer of any session; the app sends their text.

import { errText } from '../core/errors.js';
import {
  emptyState,
  iconAction,
  listRow,
  moreAction,
  pageError,
  pageShell,
  primaryAction,
  removeItem,
  rowIcon,
  rowList,
} from '../core/page.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { confirmRemove, editSheet, field } from '../core/sheet.js';
import { h, t } from '../core/ui.js';
import { scopeField, scopeLine } from './scope-field.js';

/** @type {View} */
export function promptsView(_params, outlet, ctx) {
  const { client, state } = ctx;
  const err = pageError();
  const listBox = rowList('prompts-list', h('p', { class: 'ez-faint' }, t('common.loading')));
  const page = pageShell(ctx, {
    key: 'prompts',
    title: t('nav.prompts'),
    actions: [primaryAction('prompts-new', t('prompts.new'), () => openForm(null))],
  });
  page.append(err, h('section', { 'data-part': 'page-section', 'data-section': 'prompts' }, listBox));
  outlet.append(page);

  /** @param {unknown} e */
  const fail = (e) => {
    err.textContent = errText(e);
  };
  /**
   * @param {string} id
   * @param {string} part
   */
  const control = (id, part) => controlIn(listBox, 'data-prompt', id, part);

  /** @param {SavedPrompt} p */
  const remove = (p) =>
    confirmRemove({
      title: t('prompts.deleteTitle'),
      message: t('prompts.confirmDelete', { name: p.name }),
      label: t('prompts.delete'),
      request: () => client.request('prompts.delete', { id: p.id }),
    });

  /** @type {[SavedPrompt[] | null, Profile[]] | null} what is on screen: other state changes leave the list alone */
  let shown = null;
  function render() {
    const { prompts: list, profiles } = state.get();
    if (!list || (shown && shown[0] === list && shown[1] === profiles)) return;
    shown = [list, profiles];
    if (!list.length) {
      listBox.replaceChildren(emptyState(t('prompts.empty'), { key: 'prompts' }));
      return;
    }
    keepFocus(listBox, 'data-prompt', () => draw(list, profiles));
  }

  /**
   * @param {SavedPrompt[]} list
   * @param {Profile[]} profiles
   */
  function draw(list, profiles) {
    listBox.replaceChildren(
      ...list.map((p) =>
        listRow({
          part: 'prompt-item',
          attrs: { 'data-prompt': p.id },
          lead: rowIcon('prompt'),
          title: h('strong', { 'data-part': 'prompt-name', class: 'ez-mono' }, `/${p.name}`),
          detail: p.description
            ? h('p', { 'data-part': 'prompt-description' }, p.description)
            : h('p', { 'data-part': 'prompt-text', title: p.text }, p.text),
          meta: h('p', {}, scopeLine('prompt', p.scope, profiles)),
          actions: [
            iconAction('prompt-edit', 'edit', `${t('prompts.edit')}: /${p.name}`, () => openForm(p)),
            moreAction('prompt-menu', `${t('prompts.actions')}: /${p.name}`, () => [
              removeItem(
                t('prompts.delete'),
                () => remove(p),
                () => control(p.id, 'prompt-menu'),
                fail,
              ),
            ]),
          ],
        }),
      ),
    );
  }

  /** @param {SavedPrompt | null} p null makes a new one */
  function openForm(p) {
    err.textContent = '';
    const name = h('input', {
      class: 'ez-input ez-mono',
      id: 'prompt-name',
      'data-part': 'prompt-name-input',
      value: p?.name ?? '',
      required: true,
      maxlength: 64,
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: t('prompts.f.namePlaceholder'),
    });
    const description = h('input', {
      class: 'ez-input',
      id: 'prompt-description',
      'data-part': 'prompt-description-input',
      value: p?.description ?? '',
      maxlength: 300,
      placeholder: t('prompts.f.descriptionPlaceholder'),
    });
    const text = h(
      'textarea',
      {
        class: 'ez-textarea',
        id: 'prompt-text',
        'data-part': 'prompt-text-input',
        rows: 10,
        required: true,
        maxlength: 20000,
        placeholder: t('prompts.f.textPlaceholder'),
      },
      p?.text ?? '',
    );
    editSheet({
      part: 'prompt',
      parts: { form: 'prompt-form', save: 'prompt-save', cancel: 'prompt-cancel', remove: 'prompt-delete' },
      title: p ? t('prompts.editTitle') : t('prompts.newTitle'),
      saveLabel: t(p ? 'common.save' : 'prompts.create'),
      body: [
        field(t('prompts.f.name'), name, { hint: t('prompts.f.nameHint') }),
        field(t('prompts.f.description'), description),
        field(t('prompts.f.text'), text, { hint: t('prompts.f.textHint') }),
      ],
      scope: scopeField('prompt', state.get().profiles, p?.scope),
      remove: p ? { label: t('prompts.delete'), run: () => remove(p) } : undefined,
      refocus: () => (p ? control(p.id, 'prompt-edit') : null),
      submit: ({ scope }) => {
        const body = { name: name.value.trim(), description: description.value.trim(), text: text.value, scope };
        return p ? client.request('prompts.update', { id: p.id, ...body }) : client.request('prompts.create', body);
      },
    });
  }

  const off = state.subscribe(render);
  let updated = false; // a prompts.updated event is newer than the list reply
  const offUpdated = client.on('prompts.updated', () => {
    updated = true;
  });
  // the list in the state may be older than this page: ask once
  client
    .request('prompts.list')
    .then((prompts) => updated || state.set({ prompts }))
    .catch(fail);
  render();
  return () => {
    off();
    offUpdated();
  };
}
