// Route /prompts: saved prompts, called with /name in the composer of any session; the app sends their text.

import { confirmDialog, openMenu } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { dirtyGuard, field, openSheet, spacer } from '../core/sheet.js';
import { h, icon, t } from '../core/ui.js';
import { scopeField, scopeLine } from './scope-field.js';

/** @type {View} */
export function promptsView(_params, outlet, ctx) {
  const { client, state } = ctx;
  ctx.setHeader(
    t('nav.prompts'),
    h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'prompts-new', onclick: () => openForm(null) },
      icon('plus'),
      t('prompts.new'),
    ),
  );
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'prompts-error' });
  // the empty state explains prompts itself; the intro is for a list that is there
  const intro = h('p', { 'data-part': 'prompts-intro', hidden: true }, t('prompts.intro'));
  const listBox = h('div', { 'data-part': 'prompts-list' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  outlet.append(
    h(
      'div',
      { 'data-part': 'page', 'data-page': 'prompts' },
      err,
      h('section', { 'data-part': 'page-section', 'data-section': 'prompts' }, intro, listBox),
    ),
  );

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
    intro.hidden = !list.length;
    if (!list.length) {
      listBox.replaceChildren(
        h(
          'div',
          { 'data-part': 'page-empty', 'data-empty': 'prompts' },
          h('strong', {}, t('prompts.emptyTitle')),
          h('p', {}, t('prompts.empty')),
          h(
            'button',
            { class: 'ez-btn', type: 'button', 'data-part': 'prompts-empty-new', onclick: () => openForm(null) },
            icon('plus'),
            t('prompts.new'),
          ),
        ),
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
    /**
     * @param {string} part
     * @param {IconName} name
     * @param {string} label
     * @param {() => void} onclick
     */
    const iconBtn = (part, name, label, onclick) =>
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
          onclick,
        },
        icon(name),
      );
    listBox.replaceChildren(
      ...list.map((p) => {
        const more = iconBtn('prompt-menu', 'more', `${t('prompts.actions')}: /${p.name}`, () =>
          openMenu(more, [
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
        );
        more.setAttribute('aria-haspopup', 'menu');
        more.setAttribute('aria-expanded', 'false');
        more.dataset.menuAlign = 'end';
        return h(
          'article',
          { 'data-part': 'prompt-item', 'data-prompt': p.id },
          h(
            'div',
            { 'data-part': 'prompt-main' },
            h('strong', { 'data-part': 'prompt-name', class: 'ez-mono' }, `/${p.name}`),
            p.description ? h('p', { 'data-part': 'prompt-description' }, p.description) : null,
            h('p', { 'data-part': 'prompt-text' }, p.text),
            scopeLine('prompt', p.scope, profiles),
          ),
          h(
            'div',
            { 'data-part': 'row-actions' },
            iconBtn('prompt-edit', 'edit', `${t('prompts.edit')}: /${p.name}`, () => openForm(p)),
            more,
          ),
        );
      }),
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
      foot: [
        del,
        spacer(),
        h('button', { class: 'ez-btn', type: 'button', 'data-part': 'prompt-cancel', onclick: () => sheet.close() }, t('common.cancel')),
        save,
      ],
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
