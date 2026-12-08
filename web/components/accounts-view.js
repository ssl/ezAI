// Route /accounts: every account with the room left on it.

import { PROVIDER_NAMES, usable, watchLimits, windowsView } from '../core/accounts-data.js';
import { errText } from '../core/errors.js';
import { emptyState, iconAction, listRow, pageShell, rowList } from '../core/page.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { openSheet, sheetFoot, sheetSection } from '../core/sheet.js';
import { h, profileColorVar, t } from '../core/ui.js';
import { accountsPanel } from './accounts.js';
import { profileEditor } from './profile-editor.js';

/** @type {View} */
export function accountsView(_params, outlet, ctx) {
  const { client, state } = ctx;
  let alive = true;
  const panel = accountsPanel(ctx, { addInHeader: true });
  const list = rowList('account-list');
  const watch = watchLimits(client, () => alive && render());
  /** @param {Profile} p */
  const stateText = (p) =>
    `${PROVIDER_NAMES[p.type] ?? p.type}, ${t(p.type === 'api' ? (usable(p) ? 'accounts.apiReady' : 'accounts.noKey') : usable(p) ? 'accounts.ready' : 'accounts.signedOut')}`;
  /** @param {Profile} p */
  const canSignIn = (p) => panel.admin && (p.type === 'chatgpt' || p.type === 'google' || p.type === 'claude');

  /** @param {Profile} p */
  function manage(p) {
    const editor = profileEditor(ctx, p);
    const save = editor.querySelector('[data-part="profile-save"]');
    const result = h('p', { 'data-part': 'profile-test-result', 'aria-live': 'polite' });
    const test = h(
      'button',
      {
        class: 'ez-btn',
        type: 'button',
        'data-part': 'profile-test',
        onclick: async () => {
          test.disabled = true;
          result.className = 'ez-faint';
          result.textContent = t('settings.testing');
          try {
            const r = await client.request('profiles.test', { id: p.id });
            result.className = r.ok ? 'ez-badge' : 'ez-error';
            if (r.ok) result.dataset.tone = 'success';
            else delete result.dataset.tone;
            result.textContent = r.ok ? t('settings.testOk', { model: r.detail ?? '' }) : t('settings.testFail', { error: r.error ?? '' });
          } catch (e) {
            result.className = 'ez-error';
            result.textContent = errText(e);
          }
          test.disabled = false;
        },
      },
      t('settings.test'),
    );
    const relink = canSignIn(p)
      ? h(
          'button',
          { class: 'ez-btn', type: 'button', 'data-part': 'account-relink', onclick: () => panel.open(p) },
          t(usable(p) ? 'settings.accounts.relink' : 'accounts.signIn'),
        )
      : null;

    const remove = panel.admin
      ? h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'danger',
            type: 'button',
            'data-part': 'account-remove',
            onclick: async () => {
              // the page's own status line is behind this sheet
              const gone = await panel.remove(p, (text) => {
                result.className = 'ez-error';
                delete result.dataset.tone;
                result.textContent = text;
              });
              if (gone) sheet.close();
            },
          },
          t('settings.accounts.remove'),
        )
      : null;
    const sheet = openSheet({
      title: p.label,
      part: 'account-edit',
      body: [
        h(
          'p',
          { 'data-part': 'sheet-lead' },
          h('span', { class: 'ez-dot', style: { background: profileColorVar(p.color) } }),
          stateText(p),
        ),
        editor,
        // an API account has no sign-in, only the test of its key and address
        sheetSection(p.type === 'api' ? '' : t('accounts.loginTitle'), h('div', { 'data-part': 'sheet-actions' }, test, relink), result),
      ],
      foot: sheetFoot({ remove, cancelPart: 'profile-cancel', save: /** @type {HTMLElement} */ (save), onCancel: () => sheet.close() }),
      // the list may have been redrawn under the sheet, which replaced the button that opened it
      onClose: () => controlIn(list, 'data-profile', p.id, 'profile-edit')?.focus(),
    });
  }

  /** @param {Profile} p */
  function row(p) {
    const signedOut = !usable(p);
    return listRow({
      tag: 'div',
      part: 'settings-profile',
      attrs: { 'data-profile': p.id, 'data-type': p.type },
      lead: h('span', { class: 'ez-dot', style: { background: profileColorVar(p.color) } }),
      title: h('strong', { 'data-part': 'account-title' }, p.label),
      detail: h('p', { 'data-part': 'profile-secret' }, stateText(p)),
      aside: windowsView(p, watch.limits.get(p.id)),
      actions: [
        signedOut && canSignIn(p)
          ? h(
              'button',
              { class: 'ez-btn', type: 'button', 'data-part': 'account-signin', onclick: () => panel.open(p) },
              t('accounts.signIn'),
            )
          : null,
        iconAction('profile-edit', 'edit', `${t('accounts.manage')}: ${p.label}`, () => manage(p)),
      ],
    });
  }

  function render() {
    const profiles = state.get().profiles.filter((p) => p.type !== 'ollama'); // local models are managed under Models
    keepFocus(list, 'data-profile', () =>
      list.replaceChildren(
        ...(profiles.length
          ? profiles.map(row)
          : [
              emptyState(t('accounts.empty'), {
                key: 'accounts',
                action: panel.admin ? { part: 'account-empty-add', label: t('settings.accounts.add'), onclick: () => panel.open() } : null,
              }),
            ]),
      ),
    );
  }
  render();
  const unsub = state.subscribe(() => alive && render());

  const page = pageShell(ctx, {
    key: 'accounts',
    title: t('nav.accounts'),
    lead: t('accounts.lead'),
    actions: [panel.admin ? panel.addBtn : null],
  });
  page.append(h('section', { 'data-part': 'page-section', 'data-section': 'accounts' }, list, panel.root));
  outlet.append(page);

  return () => {
    alive = false;
    unsub();
    watch.dispose();
    panel.dispose();
  };
}
