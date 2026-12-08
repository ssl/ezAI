// Route /skills: the folders of ezAI's skills folder, linked into each account's Claude Code and Codex while they are on.

import { confirmDialog, openMenu } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { dirtyGuard, field, openSheet, spacer } from '../core/sheet.js';
import { h, icon, t } from '../core/ui.js';
import { openFolderPicker } from './folder-picker.js';
import { scopeField, scopeLine } from './scope-field.js';

/** @type {View} */
export function skillsView(_params, outlet, ctx) {
  const { client, state } = ctx;
  ctx.setHeader(
    t('nav.skills'),
    h(
      'button',
      { class: 'ez-btn', type: 'button', 'data-part': 'skills-import', onclick: () => openImport() },
      icon('folder'),
      t('skills.import'),
    ),
    h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'skills-new', onclick: () => openCreate() },
      icon('plus'),
      t('skills.new'),
    ),
  );
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'skills-error' });
  const dirLine = h('span', { 'data-part': 'skills-dir', class: 'ez-mono' });
  const intro = h('p', { 'data-part': 'skills-intro' }, t('skills.intro'), ' ', dirLine);
  const listBox = h('div', { 'data-part': 'skills-list' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  outlet.append(
    h(
      'div',
      { 'data-part': 'page', 'data-page': 'skills' },
      err,
      h('section', { 'data-part': 'page-section', 'data-section': 'skills' }, intro, listBox),
    ),
  );

  /** @type {Skill[] | null} */
  let skills = null;
  /** @param {unknown} e */
  const fail = (e) => {
    err.textContent = errText(e);
  };
  const load = () =>
    client
      .request('skills.list')
      .then((r) => {
        dirLine.textContent = t('skills.dir', { path: r.dir });
        skills = r.skills;
        render();
      })
      .catch(fail);

  /** @param {Skill} s */
  async function remove(s) {
    const sure = await confirmDialog({
      title: t('skills.deleteTitle'),
      message: t('skills.confirmDelete', { name: s.name, folder: s.folder }),
      confirmLabel: t('skills.delete'),
      danger: true,
    });
    if (!sure) return false;
    await client.request('skills.delete', { id: s.id });
    return true;
  }

  function render() {
    if (!skills) return;
    if (!skills.length) {
      listBox.replaceChildren(
        h(
          'div',
          { 'data-part': 'page-empty', 'data-empty': 'skills' },
          h('strong', {}, t('skills.emptyTitle')),
          h('p', {}, t('skills.empty')),
          h(
            'button',
            { class: 'ez-btn', type: 'button', 'data-part': 'skills-empty-new', onclick: () => openCreate() },
            icon('plus'),
            t('skills.new'),
          ),
        ),
      );
      return;
    }
    const list = skills;
    keepFocus(listBox, 'data-skill', () => draw(list));
  }

  /** @param {Skill[]} list */
  function draw(list) {
    const profiles = state.get().profiles;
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
      ...list.map((s) => {
        const toggle = h('input', {
          class: 'ez-switch',
          type: 'checkbox',
          role: 'switch',
          'data-part': 'skill-toggle',
          'aria-label': `${t('skills.enabled')}: ${s.name}`,
          checked: s.enabled,
          onchange: async () => {
            try {
              await client.request('skills.update', { id: s.id, enabled: toggle.checked });
            } catch (e) {
              toggle.checked = !toggle.checked;
              fail(e);
            }
          },
        });
        const more = iconBtn('skill-menu', 'more', `${t('skills.actions')}: ${s.name}`, () =>
          openMenu(more, [
            {
              label: t('skills.delete'),
              danger: true,
              onSelect: () =>
                remove(s)
                  .then((gone) => {
                    if (!gone) controlIn(listBox, 'data-skill', s.id, 'skill-menu')?.focus();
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
          { 'data-part': 'skill-item', 'data-skill': s.id, 'data-enabled': String(s.enabled) },
          toggle,
          h(
            'div',
            { 'data-part': 'skill-main' },
            h('strong', { 'data-part': 'skill-name' }, s.name),
            h('p', { 'data-part': 'skill-description' }, s.description || t('skills.noDescription')),
            h('span', { 'data-part': 'skill-folder', class: 'ez-mono' }, s.folder),
            scopeLine('skill', s.scope, profiles),
          ),
          h(
            'div',
            { 'data-part': 'row-actions' },
            iconBtn('skill-edit', 'edit', `${t('skills.edit')}: ${s.name}`, () => openEdit(s)),
            more,
          ),
        );
      }),
    );
  }

  /**
   * The parts every sheet shares: the accounts, the switch, the message line and the buttons.
   * @param {{ title: string, part: string, body: HTMLElement[], scope?: MemoryScope, enabled?: boolean, saveLabel: string, skill?: Skill,
   *   submit: (extra: { scope: MemoryScope, enabled: boolean }) => Promise<unknown> }} o
   */
  function sheetWith(o) {
    err.textContent = '';
    const scope = scopeField('skill', state.get().profiles, o.scope);
    const enabled = h('input', {
      class: 'ez-switch',
      type: 'checkbox',
      role: 'switch',
      'data-part': 'skill-enabled-input',
      checked: o.enabled ?? true,
    });
    const ferr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sheet-msg' });
    const save = h('button', { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': 'skill-save' }, o.saveLabel);
    const skill = o.skill;
    const del = skill
      ? h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'danger',
            type: 'button',
            'data-part': 'skill-delete',
            onclick: async () => {
              try {
                if (await remove(skill)) sheet.close();
              } catch (e) {
                ferr.textContent = errText(e);
              }
            },
          },
          t('skills.delete'),
        )
      : null;
    let guard = () => false;
    const sheet = openSheet({
      title: o.title,
      part: 'skill',
      formPart: o.part,
      guard: () => guard(),
      body: [...o.body, scope.node, h('label', { class: 'ez-check', 'data-part': 'skill-enabled' }, enabled, t('skills.f.enabled')), ferr],
      foot: [
        del,
        spacer(),
        h('button', { class: 'ez-btn', type: 'button', 'data-part': 'skill-cancel', onclick: () => sheet.close() }, t('common.cancel')),
        save,
      ],
      onClose: () => (skill ? controlIn(listBox, 'data-skill', skill.id, 'skill-edit') : null)?.focus(),
      onSubmit: async () => {
        ferr.textContent = '';
        const picked = scope.value();
        if (!picked) {
          ferr.textContent = t('memory.pickAccount');
          return;
        }
        save.disabled = true;
        try {
          await o.submit({ scope: picked, enabled: enabled.checked });
          sheet.close();
        } catch (e) {
          save.disabled = false;
          ferr.textContent = errText(e);
        }
      },
    });
    guard = dirtyGuard(sheet.body);
  }

  function openCreate() {
    const name = h('input', {
      class: 'ez-input ez-mono',
      id: 'skill-name',
      'data-part': 'skill-name-input',
      required: true,
      maxlength: 64,
      pattern: '[a-z0-9][a-z0-9\\-]*',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: t('skills.f.namePlaceholder'),
    });
    const description = h('input', {
      class: 'ez-input',
      id: 'skill-description',
      'data-part': 'skill-description-input',
      required: true,
      placeholder: t('skills.f.descriptionPlaceholder'),
    });
    const instructions = h('textarea', {
      class: 'ez-textarea',
      id: 'skill-instructions',
      'data-part': 'skill-instructions-input',
      rows: 10,
      placeholder: t('skills.f.instructionsPlaceholder'),
    });
    sheetWith({
      title: t('skills.newTitle'),
      part: 'skill-form',
      saveLabel: t('skills.create'),
      body: [
        field(t('skills.f.name'), name, { hint: t('skills.f.nameHint') }),
        field(t('skills.f.description'), description, { hint: t('skills.f.descriptionHint') }),
        field(t('skills.f.instructions'), instructions),
      ],
      submit: (extra) =>
        client.request('skills.create', {
          name: name.value.trim(),
          description: description.value.trim(),
          instructions: instructions.value,
          ...extra,
        }),
    });
  }

  function openImport() {
    const path = h('input', {
      class: 'ez-input ez-mono',
      id: 'skill-path',
      'data-part': 'skill-path-input',
      required: true,
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: t('skills.f.pathPlaceholder'),
    });
    const browse = h(
      'button',
      {
        class: 'ez-btn',
        type: 'button',
        'data-part': 'skill-browse',
        'aria-haspopup': 'dialog',
        'aria-expanded': 'false',
        onclick: (/** @type {MouseEvent} */ e) =>
          openFolderPicker(/** @type {HTMLElement} */ (e.currentTarget), {
            client,
            value: path.value.trim() || null,
            onPick: (p) => {
              path.value = p;
              path.focus();
            },
          }),
      },
      icon('folder'),
      t('skills.f.browse'),
    );
    sheetWith({
      title: t('skills.importTitle'),
      part: 'skill-import-form',
      saveLabel: t('skills.import'),
      body: [field(t('skills.f.path'), h('div', { 'data-part': 'skill-path' }, path, browse), { hint: t('skills.f.pathHint') })],
      submit: (extra) => client.request('skills.import', { path: path.value.trim(), ...extra }),
    });
  }

  /** @param {Skill} s */
  async function openEdit(s) {
    err.textContent = '';
    /** @type {SkillDetail} */
    let detail;
    try {
      detail = await client.request('skills.get', { id: s.id });
    } catch (e) {
      fail(e);
      return;
    }
    const text = h(
      'textarea',
      { class: 'ez-textarea ez-mono', id: 'skill-text', 'data-part': 'skill-text-input', rows: 18, required: true, spellcheck: 'false' },
      detail.text,
    );
    sheetWith({
      title: t('skills.editTitle'),
      part: 'skill-form',
      saveLabel: t('common.save'),
      skill: s,
      scope: s.scope,
      enabled: s.enabled,
      body: [
        h('p', { 'data-part': 'skill-sheet-folder', class: 'ez-mono ez-faint' }, s.folder),
        field(t('skills.f.text'), text, { hint: t('skills.f.textHint') }),
      ],
      submit: (extra) =>
        client.request('skills.update', { id: s.id, ...(text.value !== detail.text ? { text: text.value } : {}), ...extra }),
    });
  }

  const off = client.on('skills.updated', (e) => {
    skills = e.skills;
    render();
  });
  // the rows name accounts: redrawn when those change, not on every change of the state
  let profiles = state.get().profiles;
  const offState = state.subscribe((st) => {
    if (st.profiles === profiles) return;
    profiles = st.profiles;
    render();
  });
  load();
  return () => {
    off();
    offState();
  };
}
