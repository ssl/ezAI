// Route /prompts: saved prompts, called with /name in the composer of any session; the app sends their text.

import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { emptyState, iconAction, listRow, moreAction, pageShell, primaryAction, rowIcon, rowList } from '../core/page.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { dirtyGuard, field, openSheet, sheetFoot } from '../core/sheet.js';
import { h, t } from '../core/ui.js';
import { scopeField, scopeLine } from './scope-field.js';

/** @type {View} */
export function promptsView(_params, outlet, ctx) {
  const { client, state } = ctx;
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'prompts-error' });
  const listBox = rowList('prompts-list', h('p', { class: 'ez-faint' }, t('common.loading')));
  const page = pageShell(ctx, {
    key: 'prompts',
    title: t('nav.prompts'),
    lead: t('prompts.lead'),
    actions: [primaryAction('prompts-new', t('prompts.new'), () => openForm(null))],
  });
  page.append(err, h('section', { 'data-part': 'page-section', 'data-section': 'prompts' }, listBox));
  outlet.append(page);

  /** @param {unknown} e */
  const fail = (e) => {
    err.textContent = errText(e);
  };

  /** @param {SavedPrompt} p */
  async function remove(p) {
    const sure = await confirmDialog({
      title: t('prompts.deleteTitle'),
      message: t('prompts.confirmDelete', { name: p.name }),
      confirmLabel: t('prompts.delete'),
      danger: true,
    });
    if (!sure) return false;
    await client.request('prompts.delete', { id: p.id });
    return true;
  }

  /** @type {[SavedPrompt[] | null, Profile[]] | null} what is on screen: other state changes leave the list alone */
  let shown = null;
  function render() {
    const { prompts: list, profiles } = state.get();
    if (!list || (shown && shown[0] === list && shown[1] === profiles)) return;
    shown = [list, profiles];
    if (!list.length) {
      listBox.replaceChildren(
        emptyState(t('prompts.empty'), {
          key: 'prompts',
          action: { part: 'prompts-empty-new', label: t('prompts.new'), onclick: () => openForm(null) },
        }),
      );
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
              {
                label: t('prompts.delete'),
                danger: true,
                onSelect: () =>
                  remove(p)
                    .then((gone) => {
                      if (!gone) controlIn(listBox, 'data-prompt', p.id, 'prompt-menu')?.focus();
                    })
                    .catch(fail),
              },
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
    const scope = scopeField('prompt', state.get().profiles, p?.scope);
    const ferr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sheet-msg' });
    const save = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': 'prompt-save' },
      t(p ? 'common.save' : 'prompts.create'),
    );
    const del = p
      ? h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'danger',
            type: 'button',
            'data-part': 'prompt-delete',
            onclick: async () => {
              try {
                if (await remove(p)) sheet.close();
              } catch (e) {
                ferr.textContent = errText(e);
              }
            },
          },
          t('prompts.delete'),
        )
      : null;
    let guard = () => false;
    const sheet = openSheet({
      title: p ? t('prompts.editTitle') : t('prompts.newTitle'),
      part: 'prompt',
      formPart: 'prompt-form',
      guard: () => guard(),
      body: [
        field(t('prompts.f.name'), name, { hint: t('prompts.f.nameHint') }),
        field(t('prompts.f.description'), description),
        field(t('prompts.f.text'), text, { hint: t('prompts.f.textHint') }),
        scope.node,
        ferr,
      ],
      foot: sheetFoot({ remove: del, cancelPart: 'prompt-cancel', save, onCancel: () => sheet.close() }),
      onClose: () => (p ? controlIn(listBox, 'data-prompt', p.id, 'prompt-edit') : null)?.focus(),
      onSubmit: async () => {
        ferr.textContent = '';
        const picked = scope.value();
        if (!picked) {
          ferr.textContent = t('memory.pickAccount');
          return;
        }
        const body = { name: name.value.trim(), description: description.value.trim(), text: text.value, scope: picked };
        save.disabled = true;
        try {
          if (p) await client.request('prompts.update', { id: p.id, ...body });
          else await client.request('prompts.create', body);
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
    .request('prompts.list')
    .then((prompts) => state.set({ prompts }))
    .catch(fail);
  render();
  return () => {
    off();
  };
}
