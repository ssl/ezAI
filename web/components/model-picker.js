// Model picker: a Claude account's models as Claude Code lays them out (the main few, then a side menu of more); otherwise
// Claude families (Opus, Sonnet, Haiku, Fable) with a side menu of versions, and other models (Ollama) flat.

import { watchPopover } from '../core/popover.js';
import { h, icon, t } from '../core/ui.js';

const FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];
const FAM_RE = /^claude-(opus|sonnet|haiku|fable)-/;
/** @param {string} s */
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A model as the picker needs it: a ModelOption, or only an id for a model the list does not know.
 * `unavailable` says why it cannot run the session kind at hand (shown as its hint); `disabled` keeps it from being picked.
 * @typedef {Pick<ModelOption, 'id'> & Partial<Pick<ModelOption, 'label' | 'description' | 'section'>> & { unavailable?: string, disabled?: boolean }} PickerModel
 */
/**
 * A Claude family: `alias` is the bare name ('opus' = the latest), `versions` the pinned ones, newest first.
 * @typedef {{ key: string, label: string, alias: PickerModel | null, versions: PickerModel[] }} ModelFamily
 */
/**
 * A row with a side menu: a family's versions, or the models filed behind "More models".
 * @typedef {{ label: string, versions: PickerModel[] }} SubList
 */

/**
 * @param {PickerModel[]} models
 * @returns {{ families: ModelFamily[], other: PickerModel[] }}
 */
function modelTree(models) {
  /** @type {Map<string, ModelFamily>} */
  const fams = new Map(FAMILIES.map((f) => [f, { key: f, label: cap(f), alias: null, versions: [] }]));
  /** @type {PickerModel[]} */
  const other = [];
  const seen = new Set();
  for (const m of models) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const base = m.id.replace(/\[.*\]$/, '');
    const fam = fams.get(FAM_RE.exec(m.id)?.[1] ?? '');
    const f = fam ? null : fams.get(base);
    if (fam) fam.versions.push(m);
    else if (f) {
      if (base === m.id && !f.alias) f.alias = m;
      else f.versions.unshift(m);
    } else other.push(m);
  }
  return { families: [...fams.values()].filter((f) => f.alias || f.versions.length), other };
}

/**
 * Short label for a model id ('opus' → 'Opus', 'claude-opus-4-8' → 'Opus 4.8').
 * @param {PickerModel[]} models
 * @param {string | null | undefined} id
 * @returns {string}
 */
export function modelLabel(models, id) {
  if (!id) return t('model.default');
  const m = models.find((x) => x.id === id);
  if (m?.label && m.id !== m.label) return m.label.replace(/\s*\(.*\)$/, '');
  const base = id.replace(/\[.*\]$/, '');
  if (FAMILIES.includes(base)) return cap(base);
  if (id === 'default') return t('model.default');
  const [, family, version] = /^claude-([a-z]+)-([\d-]+)(\[.*\])?$/.exec(id) ?? []; // e.g. a fallback model Claude Code switched to
  if (family && version)
    return `${cap(family)} ${version
      .split('-')
      .filter((v) => v && !/^\d{8}$/.test(v))
      .join('.')}`;
  return m?.label ?? id;
}

/** @type {(() => void) | null} closes the one open picker */
let current = null;
window.addEventListener('ez:route', () => closeModelPicker()); // a menu belongs to the screen it was opened on
function closeModelPicker() {
  current?.();
  current = null;
}

/**
 * @param {HTMLElement} anchor
 * @param {{ models: PickerModel[], value?: string | null, onSelect: (id: string) => void }} options
 */
export function openModelPicker(anchor, { models, value, onSelect }) {
  closeModelPicker();
  const { families, other } = modelTree(models.filter((m) => !m.section));
  const menu = h('div', { role: 'menu', 'data-part': 'model-picker', class: 'ez-popover' });
  /** @type {HTMLDivElement | null} the open side menu of versions */
  let sub = null;
  /** @param {string} id */
  const choose = (id) => {
    closeModelPicker();
    onSelect(id);
    anchor.focus?.();
  };
  /**
   * A row that opens a side menu is a plain item; one that is a model says whether it is the chosen one.
   * @param {{ label: string, hint?: string | null, active?: boolean, more?: boolean, attrs?: HAttrs<HTMLButtonElement>, onclick: (e: HEvent<MouseEvent, HTMLButtonElement>) => void }} opts
   */
  const row = (opts) =>
    h(
      'button',
      {
        type: 'button',
        role: opts.more ? 'menuitem' : 'menuitemradio',
        'aria-checked': opts.more ? null : String(!!opts.active),
        'data-part': 'model-row',
        'data-active': opts.active ? 'true' : null,
        ...opts.attrs,
        onclick: opts.onclick,
      },
      h(
        'span',
        { 'data-part': 'model-row-main' },
        h('span', { 'data-part': 'model-row-label' }, opts.label),
        opts.hint ? h('span', { 'data-part': 'model-row-hint' }, opts.hint) : null,
      ),
      opts.active ? icon('check') : null,
      opts.more ? icon('chevronRight') : null,
    );
  /**
   * The row of one model.
   * @param {PickerModel} m
   * @param {string} label
   */
  const modelRow = (m, label) =>
    row({
      label,
      hint: m.unavailable || m.description || null,
      active: m.id === value,
      attrs: { 'data-model': m.id, 'data-unavailable': m.unavailable ? 'true' : null, disabled: !!m.disabled && m.id !== value },
      onclick: () => choose(m.id),
    });

  /**
   * @param {SubList} fam
   * @param {HTMLElement} rowEl
   */
  function openSub(fam, rowEl) {
    closeSub();
    const el = h(
      'div',
      { role: 'menu', 'data-part': 'model-sub', class: 'ez-popover', 'aria-label': fam.label },
      fam.versions.map((v) => modelRow(v, v.label ?? v.id)),
    );
    sub = el;
    document.body.append(el);
    const r = rowEl.getBoundingClientRect(),
      mr = menu.getBoundingClientRect();
    const w = el.offsetWidth,
      hgt = el.offsetHeight;
    let left = mr.right + 4;
    if (left + w > window.innerWidth - 8) left = Math.max(8, mr.left - w - 4);
    const top = Math.min(Math.max(8, r.top - 4), window.innerHeight - hgt - 8);
    Object.assign(el.style, { left: `${left}px`, top: `${top}px` });
    rowEl.setAttribute('aria-expanded', 'true');
  }
  function closeSub() {
    sub?.remove();
    sub = null;
    for (const b of menu.querySelectorAll('[aria-expanded="true"]')) b.setAttribute('aria-expanded', 'false');
  }

  /**
   * A row that opens a side menu on hover, ArrowRight or its chevron.
   * @param {SubList} list
   * @param {HTMLButtonElement} r
   */
  const withSub = (list, r) => {
    r.setAttribute('aria-expanded', 'false');
    r.addEventListener('mouseenter', () => openSub(list, r));
    r.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        openSub(list, r);
        /** @type {HTMLButtonElement | null | undefined} */ (sub?.querySelector('button:not(:disabled)'))?.focus();
      }
    });
  };

  const sectioned = models.some((m) => m.section);
  if (sectioned) {
    const main = models.filter((m) => m.section === 'main');
    const more = models.filter((m) => m.section === 'more');
    for (const m of main) {
      const r = modelRow(m, m.label ?? m.id);
      r.addEventListener('mouseenter', closeSub);
      menu.append(r);
    }
    if (more.length) {
      const list = { label: t('model.more'), versions: more };
      const picked = more.find((m) => m.id === value);
      const r = row({
        label: list.label,
        hint: picked?.label ?? null,
        active: !!picked,
        more: true,
        attrs: { 'data-section': 'more', 'aria-haspopup': 'menu' },
        onclick: (e) => openSub(list, e.currentTarget),
      });
      withSub(list, r);
      menu.append(r);
    }
  } else {
    for (const f of families) {
      const inFam = value === f.alias?.id || f.versions.some((v) => v.id === value);
      const newest = f.versions[0];
      const pick = f.alias?.id ?? newest?.id;
      const hint = f.alias ? t('model.latest') : newest?.label;
      const r = row({
        label: f.label,
        hint,
        active: inFam,
        more: f.versions.length > 0,
        attrs: { 'data-family': f.key, 'aria-haspopup': f.versions.length ? 'menu' : null },
        onclick: (e) => {
          if (e.target instanceof Element && e.target.closest('.ez-icon') && f.versions.length) {
            openSub(f, e.currentTarget);
            return;
          }
          if (pick) choose(pick);
        },
      });
      if (!f.versions.length) r.addEventListener('mouseenter', closeSub);
      else withSub(f, r);
      menu.append(r);
    }
  }
  const rest = sectioned ? models.filter((m) => !m.section) : other;
  if (rest.length) {
    if (menu.children.length) menu.append(h('hr'));
    for (const m of rest) {
      const r = modelRow(m, m.id === 'default' ? t('model.default') : (m.label ?? m.id));
      r.addEventListener('mouseenter', closeSub);
      menu.append(r);
    }
  }
  if (!menu.children.length) menu.append(h('div', { 'data-part': 'model-empty' }, t('model.none')));
  document.body.append(menu);

  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth,
    hgt = menu.offsetHeight;
  const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
  const top = window.innerHeight - r.bottom >= hgt + 8 ? r.bottom + 4 : Math.max(8, r.top - hgt - 4);
  Object.assign(menu.style, { left: `${left}px`, top: `${top}px` });
  anchor.setAttribute('aria-expanded', 'true');
  const activeRow = /** @type {HTMLButtonElement | null} */ (menu.querySelector('button[data-active="true"]'));
  (activeRow ?? /** @type {HTMLButtonElement | null} */ (menu.querySelector('button:not(:disabled)')))?.focus();

  /** The row whose side menu is open. */
  const subOwner = () => /** @type {HTMLButtonElement | null} */ (menu.querySelector('[aria-expanded="true"]'));
  /** @param {KeyboardEvent} e */
  const onKey = (e) => {
    if (e.key === 'Tab') {
      // the menu sits at the end of the page: from the anchor, Tab lands on what follows it
      closeModelPicker();
      anchor.focus?.();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (sub?.contains(document.activeElement)) {
        const owner = subOwner();
        closeSub();
        owner?.focus();
      } else {
        closeModelPicker();
        anchor.focus?.();
      }
      return;
    }
    if (e.key === 'ArrowLeft' && sub?.contains(document.activeElement)) {
      e.preventDefault();
      const owner = subOwner();
      closeSub();
      owner?.focus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const scope = sub?.contains(document.activeElement) ? sub : menu;
    const bs = [.../** @type {NodeListOf<HTMLButtonElement>} */ (scope.querySelectorAll('button:not(:disabled)'))];
    const active = document.activeElement;
    const i = active instanceof HTMLButtonElement ? bs.indexOf(active) : -1;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? bs.length - 1 : e.key === 'ArrowDown' ? i + 1 : i - 1;
    bs[(next + bs.length) % bs.length]?.focus();
  };
  const unwatch = watchPopover({ within: () => [menu, sub, anchor], onKey, close: closeModelPicker });
  current = () => {
    unwatch();
    menu.remove();
    sub?.remove();
    sub = null;
    anchor.setAttribute('aria-expanded', 'false');
  };
}
