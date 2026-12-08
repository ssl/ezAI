// One popover list for every choice: selects, the account picker, mode and effort.

import { listKeys, watchPopover } from './popover.js';
import { h, icon } from './ui.js';

/** @type {(() => void) | null} closes the one open popover */
let current = null;
function closeChoiceMenu() {
  current?.();
  current = null;
}
/**
 * Lets another popover (the folder picker) take the single open slot.
 * @param {() => void} close
 */
export function claimPopover(close) {
  closeChoiceMenu();
  current = close;
}
/** @param {() => void} close */
export function releasePopover(close) {
  if (current === close) current = null;
}
// a menu belongs to the screen it was opened on
window.addEventListener('ez:route', () => closeChoiceMenu());

/**
 * Places `menu` under `anchor`, or above it when there is no room.
 * @param {HTMLElement} menu
 * @param {Element} anchor
 * @param {number} [minWidth]
 */
export function placePopover(menu, anchor, minWidth = 0) {
  const r = anchor.getBoundingClientRect();
  menu.style.minWidth = `${Math.min(Math.max(minWidth, Math.min(r.width, 360)), window.innerWidth - 16)}px`;
  const w = Math.min(menu.offsetWidth, window.innerWidth - 16),
    hgt = menu.offsetHeight;
  const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
  const below = window.innerHeight - r.bottom - 12,
    above = r.top - 12;
  const flip = hgt > below && above > below;
  Object.assign(menu.style, {
    left: `${left}px`,
    maxHeight: `${Math.max(160, flip ? above : below)}px`,
    top: flip ? `${Math.max(8, r.top - Math.min(hgt, above) - 4)}px` : `${r.bottom + 4}px`,
  });
}

/**
 * Returns a function that closes the menu.
 * @param {HTMLElement} anchor
 * @param {ChoiceMenuOptions} options
 * @returns {() => void}
 */
export function openChoiceMenu(anchor, { rows, footer = [], label = '', minWidth = 0 }) {
  closeChoiceMenu();
  // the actions under the list are no choices, so they stay outside the listbox
  const list = h('div', { role: 'listbox', 'aria-label': label || null, 'data-part': 'choice-list' });
  const menu = h('div', { 'data-part': 'choice-menu', class: 'ez-popover' }, list);
  /** @type {HTMLButtonElement[]} */
  const buttons = [];

  for (const row of rows) {
    const btn = h(
      'button',
      {
        type: 'button',
        role: 'option',
        'aria-selected': String(!!row.checked),
        'data-part': 'choice-row',
        'data-value': row.value ?? null,
        'data-checked': row.checked ? 'true' : 'false',
        disabled: row.disabled || null,
        onclick: () => {
          close();
          row.onSelect?.(row.value, row);
          anchor.focus?.();
        },
      },
      row.dot ? h('span', { class: 'ez-dot', style: { background: row.dot } }) : null,
      h(
        'span',
        { 'data-part': 'choice-main' },
        h('span', { 'data-part': 'choice-label' }, row.label),
        row.hint ? h('span', { 'data-part': 'choice-hint' }, row.hint) : null,
      ),
      row.aside ?? null,
      h('span', { 'data-part': 'choice-check', 'aria-hidden': 'true' }, row.checked ? icon('check') : null),
    );
    buttons.push(btn);
    list.append(btn);
  }
  if (footer.length) {
    menu.append(h('hr'));
    for (const f of footer) {
      const btn = h(
        'button',
        {
          type: 'button',
          'data-part': 'choice-row',
          'data-kind': 'action',
          onclick: () => {
            close();
            f.onSelect?.();
          },
        },
        h('span', { 'data-part': 'choice-main' }, h('span', { 'data-part': 'choice-label' }, f.label)),
      );
      buttons.push(btn);
      menu.append(btn);
    }
  }
  document.body.append(menu);
  anchor.setAttribute('aria-expanded', 'true');

  placePopover(menu, anchor, minWidth);

  const enabled = () => buttons.filter((b) => !b.disabled);
  (buttons.find((b) => b.dataset.checked === 'true' && !b.disabled) ?? enabled()[0])?.focus();

  const onKey = listKeys({ items: enabled, close: () => close(), anchor });
  const unwatch = watchPopover({ within: () => [menu, anchor], onKey, close: closeChoiceMenu });
  function close() {
    if (current !== close) return;
    unwatch();
    menu.remove();
    anchor.setAttribute('aria-expanded', 'false');
    current = null;
  }
  current = close;
  return close;
}
