// Route /skills: the folders of ezAI's skills folder, linked into each account's Claude Code and Codex while they are on.

import { errText } from '../core/errors.js';
import { fmtBytes, fmtNumber } from '../core/format.js';
import {
  emptyState,
  iconAction,
  joinMeta,
  listRow,
  moreAction,
  pageError,
  pageShell,
  primaryAction,
  removeItem,
  rowIcon,
  rowList,
  rowSwitch,
  shortPath,
  switchShows,
} from '../core/page.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { confirmRemove, editSheet, field, openSheet, sheetFoot } from '../core/sheet.js';
import { h, icon, t } from '../core/ui.js';
import { openFolderPicker } from './folder-picker.js';
import { scopeField, scopeLine } from './scope-field.js';

/** @type {View} */
export function skillsView(_params, outlet, ctx) {
  const { client, state } = ctx;
  let alive = true;
  const err = pageError();
  const listBox = rowList('skills-list', h('p', { class: 'ez-faint' }, t('common.loading')));
  const page = pageShell(ctx, {
    key: 'skills',
    title: t('nav.skills'),
    actions: [
      h(
        'button',
        { class: 'ez-btn', type: 'button', 'data-part': 'skills-hub', onclick: () => openHub() },
        icon('search'),
        t('skills.hub.browse'),
      ),
      h(
        'button',
        { class: 'ez-btn', type: 'button', 'data-part': 'skills-import', onclick: () => openImport() },
        icon('folder'),
        t('skills.import'),
      ),
      primaryAction('skills-new', t('skills.new'), () => openCreate()),
    ],
  });
  page.append(err, h('section', { 'data-part': 'page-section', 'data-section': 'skills' }, listBox));
  outlet.append(page);

  /** @type {Skill[] | null} */
  let skills = null;
  let updated = false; // a skills.updated event is newer than the first list reply
  /** @param {unknown} e */
  const fail = (e) => {
    err.textContent = errText(e);
  };
  /**
   * @param {string} id
   * @param {string} part
   */
  const control = (id, part) => controlIn(listBox, 'data-skill', id, part);
  const load = () =>
    client
      .request('skills.list')
      .then((r) => {
        if (!alive || updated) return;
        skills = r.skills;
        render();
      })
      .catch((e) => alive && fail(e));

  /** @param {Skill} s */
  const remove = (s) =>
    confirmRemove({
      title: t('skills.deleteTitle'),
      message: t('skills.confirmDelete', { name: s.name, folder: s.folder }),
      label: t('skills.delete'),
      request: () => client.request('skills.delete', { id: s.id }),
    });

  function render() {
    if (!skills) return;
    if (!skills.length) {
      listBox.replaceChildren(emptyState(t('skills.empty'), { key: 'skills' }));
      return;
    }
    const list = skills;
    keepFocus(listBox, 'data-skill', () => draw(list));
  }

  /** @param {Skill[]} list */
  function draw(list) {
    const profiles = state.get().profiles;
    listBox.replaceChildren(
      ...list.map((s) =>
        listRow({
          part: 'skill-item',
          attrs: { 'data-skill': s.id, 'data-enabled': String(s.enabled) },
          lead: rowSwitch({
            part: 'skill-toggle',
            label: `${t('skills.enabled')}: ${s.name}`,
            checked: s.enabled,
            toggle: (enabled) => client.request('skills.update', { id: s.id, enabled }),
            fail,
          }),
          title: h('strong', { 'data-part': 'skill-name' }, s.name),
          detail: h('p', { 'data-part': 'skill-description' }, s.description || t('skills.noDescription')),
          meta: h(
            'p',
            {},
            joinMeta([
              scopeLine('skill', s.scope, profiles),
              h('span', { 'data-part': 'skill-folder', class: 'ez-mono', title: s.folder }, shortPath(s.folder)),
            ]),
          ),
          actions: [
            iconAction('skill-edit', 'edit', `${t('skills.edit')}: ${s.name}`, () => openEdit(s)),
            moreAction('skill-menu', `${t('skills.actions')}: ${s.name}`, () => [
              removeItem(
                t('skills.delete'),
                () => remove(s),
                () => control(s.id, 'skill-menu'),
                fail,
              ),
            ]),
          ],
        }),
      ),
    );
  }

  /**
   * @param {{ title: string, part: string, body: HTMLElement[], scope?: AccountScope, enabled?: boolean, saveLabel: string, skill?: Skill,
   *   submit: (extra: { scope: AccountScope, enabled: boolean }) => Promise<unknown> }} o
   */
  function sheetWith(o) {
    err.textContent = '';
    const skill = o.skill;
    editSheet({
      part: 'skill',
      parts: { form: o.part, save: 'skill-save', cancel: 'skill-cancel', remove: 'skill-delete', enabled: 'skill-enabled-input' },
      title: o.title,
      saveLabel: o.saveLabel,
      body: o.body,
      scope: scopeField('skill', state.get().profiles, o.scope),
      enabled: { label: t('skills.f.enabled'), checked: o.enabled ?? true },
      remove: skill ? { label: t('skills.delete'), run: () => remove(skill) } : undefined,
      refocus: () => (skill ? control(skill.id, 'skill-edit') : null),
      submit: o.submit,
    });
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
        field(t('skills.f.description'), description),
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

  /** skills.sh search, or the skills of a pasted GitHub repository; each can be looked at before it is installed (switched off). */
  function openHub() {
    err.textContent = '';
    const q = h('input', {
      class: 'ez-input',
      type: 'search',
      id: 'skill-hub-q',
      'data-part': 'skill-hub-input',
      required: true,
      minlength: 2,
      maxlength: 500,
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: t('skills.hub.placeholder'),
    });
    const msg = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sheet-msg' });
    const results = h('div', { 'data-part': 'skill-hub-results', 'aria-live': 'polite' });
    const go = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': 'skill-hub-search' },
      t('skills.hub.search'),
    );
    let seq = 0;
    const sheet = openSheet({
      title: t('skills.hub.title'),
      part: 'skill-hub',
      formPart: 'skill-hub-form',
      body: [field(t('skills.hub.search'), q), msg, results],
      foot: sheetFoot({ cancelPart: 'skill-hub-cancel', save: go, onCancel: () => sheet.close() }),
      onSubmit: async () => {
        const mine = ++seq;
        msg.textContent = '';
        go.disabled = true;
        results.replaceChildren(h('p', { class: 'ez-faint' }, t('skills.hub.searching')));
        try {
          const found = await client.request('skills.search', { q: q.value.trim() });
          if (mine !== seq) return;
          results.replaceChildren(
            found.length
              ? rowList('skill-hub-list', ...found.map((r) => hubRow(r, msg)))
              : h('p', { class: 'ez-faint', 'data-part': 'skill-hub-empty' }, t('skills.hub.empty')),
          );
        } catch (e) {
          if (mine !== seq) return;
          results.replaceChildren();
          msg.textContent = /** @type {RequestError} */ (e)?.message === 'search unavailable' ? t('skills.hub.unavailable') : errText(e);
        } finally {
          if (mine === seq) go.disabled = false;
        }
      },
    });
  }

  /**
   * @param {SkillHubResult} r
   * @param {HTMLElement} msg
   */
  function hubRow(r, msg) {
    /** @type {SkillPreview | null} */
    let preview = null;
    const box = h('div', { 'data-part': 'skill-hub-preview', hidden: true });
    const install = h(
      'button',
      {
        class: 'ez-btn',
        'data-variant': 'primary',
        type: 'button',
        'data-part': 'skill-hub-install',
        onclick: async () => {
          msg.textContent = '';
          install.disabled = true;
          try {
            const where = preview ? { path: preview.path, ref: preview.rev } : { path: r.path, ref: r.ref };
            await client.request('skills.install', { source: r.source, skillId: r.skillId, ...where });
            install.textContent = t('skills.hub.installed');
          } catch (e) {
            install.disabled = false;
            msg.textContent = errText(e);
          }
        },
      },
      t('skills.hub.install'),
    );
    const look = h(
      'button',
      {
        class: 'ez-btn',
        type: 'button',
        'data-part': 'skill-hub-look',
        'aria-expanded': 'false',
        onclick: async () => {
          if (!box.hidden) {
            box.hidden = true;
            look.setAttribute('aria-expanded', 'false');
            return;
          }
          msg.textContent = '';
          if (!preview) {
            look.disabled = true;
            try {
              preview = await client.request('skills.preview', {
                source: r.source,
                skillId: r.skillId,
                ...(r.path !== undefined ? { path: r.path } : {}),
                ...(r.ref ? { ref: r.ref } : {}),
              });
            } catch (e) {
              msg.textContent = errText(e);
              return;
            } finally {
              look.disabled = false;
            }
            fillPreview(box, preview);
            if (preview.installed || !preview.fits) {
              install.disabled = true;
              install.textContent = preview.installed ? t('skills.hub.installed') : t('skills.hub.tooBig');
            }
          }
          box.hidden = false;
          look.setAttribute('aria-expanded', 'true');
        },
      },
      t('skills.hub.preview'),
    );
    return listRow({
      part: 'skill-hub-item',
      tag: 'div',
      attrs: { 'data-source': r.source, 'data-skill-id': r.skillId },
      lead: rowIcon('skill'),
      title: h('strong', { 'data-part': 'skill-hub-name' }, r.name),
      meta: h(
        'p',
        {},
        joinMeta([
          h('span', { 'data-part': 'skill-hub-source', class: 'ez-mono' }, r.path ? `${r.source}/${r.path}` : r.source),
          r.installs === null
            ? null
            : h('span', { 'data-part': 'skill-hub-installs' }, t('skills.hub.installs', { n: fmtNumber(r.installs) })),
        ]),
      ),
      actions: [look, install],
      extra: box,
    });
  }

  /**
   * @param {HTMLElement} box
   * @param {SkillPreview} p
   */
  function fillPreview(box, p) {
    box.replaceChildren(
      p.description ? h('p', { 'data-part': 'skill-hub-description' }, p.description) : '',
      h(
        'ul',
        { 'data-part': 'skill-hub-files', 'aria-label': t('skills.hub.files') },
        p.files.map((f) =>
          h(
            'li',
            { 'data-part': 'skill-hub-file' },
            h('span', { class: 'ez-mono' }, f.path),
            h('span', { class: 'ez-faint' }, fmtBytes(f.size)),
          ),
        ),
      ),
      p.links.length ? h('p', { class: 'ez-faint', 'data-part': 'skill-hub-links' }, t('skills.hub.links', { n: p.links.length })) : '',
      h('pre', { 'data-part': 'skill-hub-text', class: 'ez-mono', tabindex: '0' }, p.text),
    );
  }

  /** @param {Skill} s */
  async function openEdit(s) {
    err.textContent = '';
    /** @type {SkillDetail} */
    let detail;
    try {
      detail = await client.request('skills.get', { id: s.id });
    } catch (e) {
      if (alive) fail(e);
      return;
    }
    if (!alive) return; // the user went to another page while the text was on its way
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
      enabled: switchShows(control(s.id, 'skill-toggle'), s.enabled),
      body: [
        h('p', { 'data-part': 'skill-sheet-folder', class: 'ez-mono ez-faint', title: s.folder }, shortPath(s.folder)),
        field(t('skills.f.text'), text),
      ],
      submit: (extra) =>
        client.request('skills.update', { id: s.id, ...(text.value !== detail.text ? { text: text.value } : {}), ...extra }),
    });
  }

  const off = client.on('skills.updated', (e) => {
    updated = true;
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
    alive = false;
    off();
    offState();
  };
}
