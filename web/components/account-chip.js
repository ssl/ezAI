import { headroom, metered, usable } from '../core/accounts-data.js';
import { pct } from '../core/limits.js';
import { dial, h, icon, profileColorVar, t } from '../core/ui.js';

/**
 * The empty chip; paintAccountChip fills it.
 * @param {string} part
 * @param {(anchor: HTMLButtonElement) => void} onOpen
 * @returns {HTMLButtonElement}
 */
export function accountChip(part, onOpen) {
  return h('button', {
    type: 'button',
    class: 'ez-pill',
    'data-part': part,
    'data-role': 'account-chip',
    'data-menu-align': 'end',
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
    onclick: (e) => onOpen(e.currentTarget),
  });
}

/**
 * @param {HTMLElement} btn
 * @param {Profile | null | undefined} profile
 * @param {LimitWindow[] | null | undefined} windows
 * @param {{ fallback?: string, title?: string, label?: string, namePart?: string, model?: string | null }} [options] `fallback` is the name shown without a profile; the room is for `model`
 */
export function paintAccountChip(
  btn,
  profile,
  windows,
  { fallback = '', title = '', label = '', namePart = 'account-name', model = null } = {},
) {
  const free = profile && usable(profile) && metered(profile) ? headroom(windows, undefined, model) : null;
  const name = profile?.label ?? fallback;
  const text = free == null ? null : t('accounts.free', { n: pct(free).replace('%', '') });
  btn.replaceChildren(
    dial(free, profileColorVar(profile?.color ?? 4)),
    h('b', { 'data-part': namePart }, name),
    ...(text ? [h('span', { 'data-part': 'profile-free' }, text)] : []),
    icon('chevronDown'),
  );
  btn.dataset.level = free == null ? 'none' : free < 0.1 ? 'high' : free < 0.3 ? 'mid' : 'low';
  if (title) btn.title = title;
  else btn.removeAttribute('title');
  btn.setAttribute('aria-label', [label, name, text].filter(Boolean).join(', '));
}
