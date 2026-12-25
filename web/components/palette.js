// Command palette (⌘K / Ctrl+K): jump to a screen, an action or a session.
import { NAV } from '../core/nav.js';
import { h, icon, navigate, t } from '../core/ui.js';

/**
 * @typedef {{ label: string, hint: string, icon: IconName, path: string }} PaletteItem
 */

/**
 * New session, every screen of the sidebar, then the sessions.
 * @param {AppState} s
 * @returns {PaletteItem[]}
 */
export const paletteItems = (s) => [
  { label: t('nav.new'), hint: t('palette.action'), icon: 'plus', path: '/new' },
  ...NAV.flat().map(
    /** @returns {PaletteItem} */ ([key, path]) => ({ label: t(`nav.${key}`), hint: t('palette.screen'), icon: 'chevronRight', path }),
  ),
  ...s.sessions
    .filter((x) => !x.hidden)
    .map(
      /** @returns {PaletteItem} */ (x) => ({
        label: x.title || t('sidebar.untitled'),
        hint: s.profiles.find((p) => p.id === x.profileId)?.label ?? '',
        icon: 'chat',
        path: `/s/${encodeURIComponent(x.id)}`,
      }),
    ),
];

/** @type {HTMLDialogElement | null} the open palette */
let open = null;

/** @param {ViewContext} ctx */
export function openPalette(ctx) {
  // a redraw of the shell takes the dialog off the page without closing it
  if (open?.isConnected) return;
  const { state } = ctx;
  const all = () => paletteItems(state.get());
  /** @type {PaletteItem[]} */
  let items = [];
  let index = 0;
  const input = h('input', {
    type: 'text',
    'data-part': 'palette-input',
    role: 'combobox',
    'aria-expanded': 'true',
    'aria-controls': 'ez-palette-list',
    'aria-label': t('palette.title'),
    placeholder: t('palette.placeholder'),
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const list = h('ul', { 'data-part': 'palette-list', id: 'ez-palette-list', role: 'listbox' });
  const dialog = h('dialog', { 'data-part': 'palette', 'aria-label': t('palette.title') }, input, list);

  const close = () => {
    if (!open) return;
    open = null;
    dialog.close();
    dialog.remove();
  };
  /** @param {PaletteItem} item */
  const pick = (item) => {
    close();
    navigate(item.path);
  };
  /** @param {number} i */
  function select(i) {
    if (!items.length) return;
    index = (i + items.length) % items.length;
    [...list.children].forEach((li, n) => {
      li.setAttribute('aria-selected', String(n === index));
    });
    input.setAttribute('aria-activedescendant', `ez-pal-${index}`);
    list.children[index]?.scrollIntoView({ block: 'nearest' });
  }
  function render() {
    const q = input.value.trim().toLowerCase();
    items = all()
      .filter((x) => !q || `${x.label} ${x.hint}`.toLowerCase().includes(q))
      .slice(0, 40);
    list.replaceChildren(
      ...(items.length
        ? items.map((x, i) =>
            h(
              'li',
              {
                'data-part': 'palette-item',
                id: `ez-pal-${i}`,
                role: 'option',
                'aria-selected': 'false',
                onclick: () => pick(x),
                onpointermove: () => select(i),
              },
              icon(x.icon),
              h('span', {}, x.label),
              h('span', { 'data-part': 'palette-hint' }, x.hint),
            ),
          )
        : [h('li', { 'data-part': 'palette-empty' }, t('palette.empty'))]),
    );
    select(0);
  }
  input.addEventListener('input', render);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      select(index + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      select(index - 1);
    } else if (e.key === 'Enter') {
      const item = items[index];
      if (!item) return;
      e.preventDefault();
      pick(item);
    }
  });
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) close();
  });
  document.body.append(dialog);
  open = dialog;
  render();
  dialog.showModal();
  input.focus();
}

/**
 * @param {ViewContext} ctx
 */
export function bindPaletteKey(ctx) {
  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openPalette(ctx);
    }
  });
}
