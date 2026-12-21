// Settings › Computer use: the switch, and while it is on whether macOS allows Screen Recording and Accessibility. Only shown on macOS.

import { errText } from '../core/errors.js';
import { pageError } from '../core/page.js';
import { h, t } from '../core/ui.js';

/** @type {ComputerPane[]} */
const PANES = ['screen', 'accessibility'];

/**
 * An empty element until the daemon says computer use is supported here, then the whole section.
 * @param {object} o
 * @param {Client} o.client
 * @param {(label: string, id: string, control: HTMLElement) => HTMLElement} o.row
 */
export function computerUseSection({ client, row }) {
  let alive = true;
  const el = h('section', { 'data-part': 'page-section', 'data-section': 'computer', hidden: true });
  const state = h('p', { 'data-part': 'computer-state', 'aria-live': 'polite' });
  const err = pageError();
  const toggle = /** @type {HTMLInputElement} */ (
    h('input', {
      class: 'ez-switch',
      type: 'checkbox',
      role: 'switch',
      id: 'set-computer',
      'data-part': 'computer-switch',
      onchange: async () => {
        err.textContent = '';
        toggle.disabled = true;
        try {
          show(await client.request('computer.set', { enabled: toggle.checked }));
        } catch (e) {
          err.textContent = errText(e);
          await load();
        }
      },
    })
  );
  const perms = h('div', { 'data-part': 'computer-permissions' });

  /** @param {ComputerPane} pane */
  const open = async (pane) => {
    err.textContent = '';
    try {
      await client.request('computer.openSettings', { pane });
    } catch (e) {
      err.textContent = errText(e);
    }
  };
  /**
   * @param {ComputerPane} pane
   * @param {boolean} granted
   */
  const permRow = (pane, granted) =>
    h(
      'div',
      { 'data-part': 'settings-row', 'data-permission': pane, 'data-granted': String(granted) },
      h('div', { 'data-part': 'settings-row-text' }, h('span', { class: 'ez-label' }, t(`computer.${pane}`))),
      h(
        'div',
        { 'data-part': 'computer-permission' },
        h(
          'span',
          { class: 'ez-badge', 'data-part': 'computer-permission-state', 'data-tone': granted ? 'success' : 'warning' },
          t(granted ? 'computer.granted' : 'computer.missing'),
        ),
        granted
          ? null
          : h(
              'button',
              {
                type: 'button',
                class: 'ez-btn',
                'data-part': 'computer-open-settings',
                'aria-label': `${t('computer.open')} ${t(`computer.${pane}`)}`,
                onclick: () => open(pane),
              },
              t('computer.open'),
            ),
      ),
    );

  /** @param {ComputerStatus} st */
  const show = (st) => {
    if (!alive) return;
    el.hidden = !st.supported;
    toggle.checked = st.enabled;
    toggle.disabled = false;
    state.textContent = t(st.enabled ? 'computer.on' : 'computer.off');
    const p = st.permissions;
    perms.replaceChildren(...(st.enabled && p ? PANES.map((pane) => permRow(pane, p[pane])) : []));
    if (st.enabled && st.error) err.textContent = st.error;
  };
  const load = () =>
    client
      .request('computer.status')
      .then(show)
      .catch((/** @type {unknown} */ e) => {
        if (alive) err.textContent = errText(e);
      });
  // a grant in System Settings is seen when the user comes back to the page
  const onFocus = () => {
    if (toggle.checked) load();
  };
  addEventListener('focus', onFocus);
  const off = client.on('computer.updated', () => load());
  load();

  el.append(
    h('div', { 'data-part': 'section-head' }, h('h2', { 'data-part': 'settings-heading' }, t('computer.section')), h('p', {}, state)),
    h('div', { 'data-part': 'settings-body' }, row(t('computer.enable'), 'set-computer', toggle), perms, err),
  );
  return {
    el,
    stop() {
      alive = false;
      removeEventListener('focus', onFocus);
      off();
    },
  };
}
