// "All accounts" or a pick of them, for the sheets of memory, MCP servers, skills and prompts, and how a row shows the choice.

import { scopeIds } from '../core/memory.js';
import { joinMeta } from '../core/page.js';
import { h, profileColorVar, t } from '../core/ui.js';

let seq = 0;
// spelled out, so the theming docs and their test find every part
const PARTS = {
  memory: {
    all: 'memory-scope-all',
    some: 'memory-scope-some',
    accounts: 'memory-accounts',
    account: 'memory-account',
    line: 'memory-scope',
    lineAccount: 'memory-scope-account',
  },
  mcp: {
    all: 'mcp-scope-all',
    some: 'mcp-scope-some',
    accounts: 'mcp-accounts',
    account: 'mcp-account',
    line: 'mcp-scope',
    lineAccount: 'mcp-scope-account',
  },
  skill: {
    all: 'skill-scope-all',
    some: 'skill-scope-some',
    accounts: 'skill-accounts',
    account: 'skill-account',
    line: 'skill-scope',
    lineAccount: 'skill-scope-account',
  },
  prompt: {
    all: 'prompt-scope-all',
    some: 'prompt-scope-some',
    accounts: 'prompt-accounts',
    account: 'prompt-account',
    line: 'prompt-scope',
    lineAccount: 'prompt-scope-account',
  },
};

/**
 * The parts are `<prefix>-scope-all`, `<prefix>-scope-some`, `<prefix>-accounts` and `<prefix>-account` (`data-profile`).
 * `value()` is null while "only these" has none ticked.
 * @param {keyof typeof PARTS} prefix
 * @param {Profile[]} profiles
 * @param {MemoryScope | undefined} scope undefined for a new item
 * @returns {{ node: HTMLElement, value: () => MemoryScope | null }}
 */
export function scopeField(prefix, profiles, scope) {
  const current = scope ? scopeIds(scope, profiles) : 'all';
  const parts = PARTS[prefix];
  const name = `${prefix}-scope-${++seq}`;
  /**
   * @param {string} part
   * @param {boolean} checked
   */
  const radio = (part, checked) => h('input', { type: 'radio', name, 'data-part': part, checked });
  const all = radio(parts.all, current === 'all');
  const some = radio(parts.some, current !== 'all');
  const boxes = profiles.map((p) =>
    h('input', {
      type: 'checkbox',
      'data-part': parts.account,
      'data-profile': p.id,
      checked: current !== 'all' && current.includes(p.id),
    }),
  );
  const accounts = h(
    'div',
    { 'data-part': parts.accounts, role: 'group', 'aria-label': t('memory.f.accounts') },
    profiles.map((p, i) =>
      h('label', { class: 'ez-check' }, boxes[i], h('span', { class: 'ez-dot', style: { background: profileColorVar(p.color) } }), p.label),
    ),
  );
  const paint = () => {
    accounts.hidden = all.checked;
  };
  all.addEventListener('change', paint);
  some.addEventListener('change', paint);
  paint();
  const node = h(
    'fieldset',
    { 'data-part': 'field', 'data-field': 'scope' },
    h('legend', { class: 'ez-label' }, t('memory.f.accounts')),
    h('label', { class: 'ez-check' }, all, t('memory.allAccounts'), h('span', { class: 'ez-faint' }, t('memory.allHint'))),
    h('label', { class: 'ez-check' }, some, t('memory.someAccounts')),
    accounts,
  );
  return {
    node,
    value: () => {
      if (all.checked) return 'all';
      const chosen = profiles.filter((_, i) => boxes[i]?.checked).map((p) => p.id);
      return chosen.length ? chosen : null;
    },
  };
}

/**
 * The accounts of a row: `<prefix>-scope` (`data-scope` all, some or none) with a `<prefix>-scope-account` per account.
 * @param {keyof typeof PARTS} prefix
 * @param {MemoryScope} scope
 * @param {Profile[]} profiles
 */
export function scopeLine(prefix, scope, profiles) {
  const parts = PARTS[prefix];
  if (scope === 'all') return h('span', { 'data-part': parts.line, 'data-scope': 'all' }, t('memory.allAccounts'));
  if (!scope.length)
    return h('span', { class: 'ez-badge', 'data-tone': 'warning', 'data-part': parts.line, 'data-scope': 'none' }, t('memory.noAccounts'));
  return h(
    'span',
    { 'data-part': parts.line, 'data-scope': 'some' },
    joinMeta(scope.map((id) => h('span', { 'data-part': parts.lineAccount }, profiles.find((x) => x.id === id)?.label ?? id))),
  );
}
