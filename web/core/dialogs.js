// The app's menus and modal dialogs.

import { listKeys, watchPopover } from './popover.js';
import { h, t } from './ui.js';

/** @type {{ menu: HTMLElement, off: () => void, anchor: HTMLElement } | null} */
let menuState = null;
/** @type {Set<HTMLDialogElement>} */
const openDialogs = new Set();

window.addEventListener('ez:route', () => closeMenu()); // a menu belongs to the screen it was opened on
function closeMenu() {
  if (!menuState) return;
  const { menu, off, anchor } = menuState;
  menuState = null;
  off();
  menu.remove();
  anchor?.setAttribute?.('aria-expanded', 'false');
}

/**
 * A row of openMenu: an action or a line (`separator`).
 * @typedef {object} MenuItem
 * @property {HChild} [label]
 * @property {(() => void) | null} [onSelect]
 * @property {boolean} [danger]
 * @property {boolean} [disabled]
 * @property {boolean} [separator]
 */

/**
 * @param {HTMLElement} anchor
 * @param {MenuItem[]} items
 */
export function openMenu(anchor, items) {
  closeMenu();
  const menu = h('div', { role: 'menu', 'data-part': 'session-menu' });
  /** @type {HTMLButtonElement[]} */
  const buttons = [];
  for (const it of items) {
    if (it.separator) {
      menu.append(h('hr'));
      continue;
    }
    const b = h(
      'button',
      {
        type: 'button',
        role: 'menuitem',
        disabled: it.disabled,
        'data-tone': it.danger ? 'danger' : null,
        onclick: () => {
          closeMenu();
          it.onSelect?.();
        },
      },
      h('span', {}, it.label),
    );
    buttons.push(b);
    menu.append(b);
  }
  document.body.append(menu);
  anchor.setAttribute('aria-expanded', 'true');
  const r = anchor.getBoundingClientRect();
  const mw = Math.min(menu.offsetWidth, window.innerWidth - 16);
  const mh = menu.offsetHeight;
  let left = Math.min(Math.max(8, r.left), window.innerWidth - mw - 8);
  if (anchor.dataset.menuAlign === 'end') left = Math.min(Math.max(8, r.right - mw), window.innerWidth - mw - 8);
  const below = window.innerHeight - r.bottom;
  const top = below >= mh + 8 || r.top < mh + 8 ? r.bottom + 4 : r.top - mh - 4;
  Object.assign(menu.style, { left: `${left}px`, top: `${Math.max(8, top)}px`, maxHeight: `${window.innerHeight - 16}px` });
  const onKey = listKeys({ items: () => buttons.filter((b) => !b.disabled), close: closeMenu, anchor });
  const off = watchPopover({ within: () => [menu, anchor], onKey, close: closeMenu });
  menuState = { menu, off, anchor };
  buttons.find((b) => !b.disabled)?.focus();
}

let dlgSeq = 0;
/**
 * Resolves with what `close(value)` got, or with `initial` when dismissed.
 * @template T
 * @param {string} title
 * @param {(close: (value: T) => void) => (Node | null)[]} build
 * @param {NoInfer<T>} initial
 * @returns {Promise<T>}
 */
function showDialog(title, build, initial) {
  return new Promise((resolve) => {
    const tid = `session-dlg-${++dlgSeq}`;
    const dlg = h('dialog', { 'data-part': 'session-dialog', 'aria-labelledby': tid });
    let result = initial;
    /** @param {T} v */
    const close = (v) => {
      result = v;
      dlg.close();
    };
    dlg.addEventListener('close', () => {
      openDialogs.delete(dlg);
      dlg.remove();
      resolve(result);
    });
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) dlg.close();
    });
    dlg.append(h('h2', { id: tid }, title), ...build(close).filter((node) => node !== null)); // append() would print a null as text
    document.body.append(dlg);
    openDialogs.add(dlg);
    dlg.showModal();
  });
}

export function closeAllDialogs() {
  closeMenu();
  for (const d of [...openDialogs]) d.close();
}

/**
 * A modal that only shows something, with Close; resolves once it is closed.
 * @param {{ title: string, body: HChild, part: string, closePart: string }} options
 * @returns {Promise<void>}
 */
export function showDialogWith({ title, body, part, closePart }) {
  return showDialog(
    title,
    (close) => {
      const shut = h(
        'button',
        { type: 'button', class: 'ez-btn', 'data-part': closePart, onclick: () => close(undefined) },
        t('common.close'),
      );
      queueMicrotask(() => shut.focus());
      return [h('div', { 'data-part': part }, body), h('div', { 'data-part': 'session-dialog-actions' }, shut)];
    },
    undefined,
  );
}

/**
 * @param {{ title: string, message: HChild, confirmLabel?: string, danger?: boolean }} options
 * @returns {Promise<boolean>}
 */
export function confirmDialog({ title, message, confirmLabel, danger = false }) {
  return showDialog(
    title,
    (close) => {
      const ok = h(
        'button',
        {
          type: 'button',
          class: 'ez-btn',
          'data-variant': danger ? 'danger' : 'primary',
          'data-part': 'dialog-confirm',
          onclick: () => close(true),
        },
        confirmLabel ?? t('common.confirm'),
      );
      queueMicrotask(() => ok.focus());
      return [
        h('p', { 'data-part': 'session-dialog-text' }, message),
        h(
          'div',
          { 'data-part': 'session-dialog-actions' },
          h('button', { type: 'button', class: 'ez-btn', onclick: () => close(false) }, t('common.cancel')),
          ok,
        ),
      ];
    },
    false,
  );
}

/**
 * @param {{ title: string, label?: string, value?: string }} options
 * @returns {Promise<string | null>} the trimmed text, or null when cancelled or left empty
 */
export function promptDialog({ title, label, value = '' }) {
  return showDialog(
    title,
    (close) => {
      const input = h('input', { class: 'ez-input', type: 'text', value, id: 'session-prompt-input', 'aria-label': label ?? title });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          close(input.value.trim() || null);
        }
      });
      queueMicrotask(() => {
        input.focus();
        input.select();
      });
      return [
        label ? h('label', { class: 'ez-label', for: 'session-prompt-input' }, label) : null,
        input,
        h(
          'div',
          { 'data-part': 'session-dialog-actions' },
          h('button', { type: 'button', class: 'ez-btn', onclick: () => close(null) }, t('common.cancel')),
          h(
            'button',
            { type: 'button', class: 'ez-btn', 'data-variant': 'primary', onclick: () => close(input.value.trim() || null) },
            t('common.save'),
          ),
        ),
      ];
    },
    null,
  );
}

/**
 * @param {{ title: string, message?: HChild, options: { id: string, label: HChild, dot?: string | null }[] }} options
 * @returns {Promise<string | null>} the id of the chosen option, or null
 */
export function pickDialog({ title, message, options }) {
  return showDialog(
    title,
    (close) => {
      const list = h(
        'div',
        { 'data-part': 'session-pick', role: 'group', 'aria-label': title },
        options.map((o) =>
          h(
            'button',
            { type: 'button', class: 'ez-btn', 'data-id': o.id, onclick: () => close(o.id) },
            o.dot ? h('span', { class: 'ez-dot', style: { background: o.dot } }) : null,
            o.label,
          ),
        ),
      );
      queueMicrotask(() => list.querySelector('button')?.focus());
      return [
        message ? h('p', { 'data-part': 'session-dialog-text' }, message) : null,
        list,
        h(
          'div',
          { 'data-part': 'session-dialog-actions' },
          h('button', { type: 'button', class: 'ez-btn', onclick: () => close(null) }, t('common.cancel')),
        ),
      ];
    },
    null,
  );
}
