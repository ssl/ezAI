import { headroom, kindsFor, metered, PROVIDER_NAMES, usable } from '../core/accounts-data.js';
import { openChoiceMenu } from '../core/choice-menu.js';
import { pct } from '../core/limits.js';
import { h, profileColorVar, t } from '../core/ui.js';

/**
 * The right side of an account row: a meter and the free share, or why there is none.
 * @param {Profile} profile
 * @param {LimitWindow[] | undefined} windows
 */
function room(profile, windows) {
  if (!usable(profile)) return h('span', { 'data-part': 'room-note' }, t('accounts.signedOut'));
  if (profile.type === 'ollama' || profile.api?.local) return h('span', { 'data-part': 'room-note' }, t('accounts.localShort'));
  if (!metered(profile)) return h('span', { 'data-part': 'room-note' }, t('accounts.payShort'));
  const free = headroom(windows);
  if (free == null)
    return h(
      'span',
      { 'data-part': 'room-note' },
      t(profile.type === 'google' ? 'accounts.notReportedShort' : 'accounts.notMeasuredShort'),
    );
  const used = 1 - free;
  return h(
    'span',
    { 'data-part': 'room' },
    h(
      'span',
      { class: 'ez-meter', 'data-level': used > 0.9 ? 'high' : used > 0.7 ? 'mid' : 'low', 'aria-hidden': 'true' },
      h('i', { style: { width: `${Math.round(used * 100)}%` } }),
    ),
    h('span', { 'data-part': 'room-free' }, t('accounts.free', { n: pct(free).replace('%', '') })),
  );
}

/**
 * @typedef {object} AccountMenuOptions
 * @property {Profile[]} profiles
 * @property {LimitsMap} limits
 * @property {string | null} [value] id of the account in use
 * @property {(id: string) => void} [onSelect]
 * @property {ChoiceFooter[]} [footer]
 * @property {string} [label]
 * @property {SessionKind} [kind] accounts that cannot run this kind of session are shown but cannot be picked
 */

/**
 * @param {HTMLElement} anchor
 * @param {AccountMenuOptions} options
 * @returns {() => void} closes the menu
 */
export function openAccountMenu(anchor, { profiles, limits, value = null, onSelect, footer = [], label = '', kind }) {
  /** @type {ChoiceRow[]} */
  const rows = profiles.map((p) => ({
    value: p.id,
    label: p.label,
    dot: profileColorVar(p.color),
    disabled: !usable(p) || (!!kind && p.id !== value && !kindsFor(p)[kind].ok),
    hint: PROVIDER_NAMES[p.type] ?? p.type,
    aside: room(p, limits.get(p.id)),
    checked: p.id === value,
    onSelect: () => onSelect?.(p.id),
  }));
  return openChoiceMenu(anchor, { rows, footer, label, minWidth: 340 });
}
