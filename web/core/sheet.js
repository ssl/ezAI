// The sheet where things are added and edited: a panel on the right, the whole screen on a phone.
// Not a <dialog>: the app's menus live on <body> and have to stay reachable above it.

import { confirmDialog } from './dialogs.js';
import { guardLeave, h, icon, t } from './ui.js';

/** @type {Sheet | null} the one open sheet */
let current = null;
let seq = 0;

const POPOVERS =
  '[data-part="choice-menu"], [data-part="model-picker"], [data-part="session-menu"], [data-part="folder-picker"], dialog[open]';
const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

/**
 * `onSubmit` wraps body and foot in a form. `guard` asks before typed text is thrown away.
 * @param {SheetOptions} options
 * @returns {Sheet}
 */
export function openSheet({ title, part = '', body = [], foot = [], onSubmit = null, formPart = null, guard = null, onClose = null }) {
  current?.close();
  const app = /** @type {HTMLElement | null} */ (document.querySelector('[data-part="app"]'));
  const opener = /** @type {HTMLElement | null} */ (document.activeElement);
  const tid = `ez-sheet-${++seq}`;
  const heading = h('h2', { id: tid }, title);
  const bodyEl = h('div', { 'data-part': 'sheet-body' }, body);
  const footNodes = [foot].flat().filter(Boolean);
  const footEl = footNodes.length ? h('div', { 'data-part': 'sheet-foot' }, footNodes) : null;
  const inner = onSubmit
    ? h(
        'form',
        {
          'data-part': formPart ?? 'sheet-form',
          'data-sheet-inner': '',
          onsubmit: (e) => {
            e.preventDefault();
            onSubmit(e);
          },
        },
        bodyEl,
        footEl,
      )
    : h('div', { 'data-sheet-inner': '' }, bodyEl, footEl);
  const scrim = h('div', { 'data-part': 'sheet-scrim', onclick: () => ask() });
  const el = h(
    'aside',
    { 'data-part': 'sheet', 'data-sheet': part || null, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': tid },
    h(
      'header',
      { 'data-part': 'sheet-head' },
      heading,
      h(
        'button',
        {
          class: 'ez-btn',
          'data-variant': 'ghost',
          'data-size': 'icon',
          type: 'button',
          'data-part': 'sheet-close',
          'aria-label': t('common.close'),
          title: t('common.close'),
          onclick: () => ask(),
        },
        icon('x'),
      ),
    ),
    inner,
  );

  let closed = false,
    asking = false;
  /** @type {() => void} */
  let unguard = () => {};
  function close() {
    if (closed) return;
    closed = true;
    unguard();
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('ez:route', close);
    scrim.remove();
    el.remove();
    if (current === api) current = null;
    if (app?.isConnected) app.inert = false;
    onClose?.();
    if (opener?.isConnected) opener.focus?.();
  }
  const confirmDiscard = () =>
    confirmDialog({
      title: t('common.discardTitle'),
      message: t('common.discardText'),
      confirmLabel: t('common.discard'),
      danger: true,
    });
  /** Escape, the close button and a click beside the sheet ask first when something was typed. */
  async function ask() {
    if (asking) return;
    if (!guard?.()) return close();
    asking = true;
    const ok = await confirmDiscard();
    asking = false;
    if (ok) close();
  }
  /** @param {KeyboardEvent} e */
  function onKey(e) {
    if (!el.isConnected) return close();
    if (document.querySelector(POPOVERS)) return; // a menu or dialog above the sheet handles its own keys
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      ask();
      return;
    }
    if (e.key !== 'Tab') return;
    const list = [.../** @type {NodeListOf<HTMLElement>} */ (el.querySelectorAll(FOCUSABLE))].filter((n) => n.offsetParent !== null);
    const first = list[0],
      last = list[list.length - 1];
    if (!first || !last) return;
    if (!el.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    } else if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  /** @type {Sheet} */
  const api = { body: bodyEl, close };
  document.body.append(scrim, el);
  if (app) app.inert = true;
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('ez:route', close);
  // Back and links leave the view under the sheet, so they ask too
  if (guard) unguard = guardLeave(() => !guard() || confirmDiscard());
  current = api;
  queueMicrotask(() => {
    if (!closed && !el.contains(document.activeElement))
      /** @type {HTMLElement | null} */ (
        bodyEl.querySelector('input:not([type="checkbox"]), textarea, button.ez-select') ?? el.querySelector(FOCUSABLE)
      )?.focus();
  });
  return api;
}

/**
 * True once any field inside `root` differs from when this was called.
 * @param {HTMLElement} root
 * @param {() => unknown} [extra] more state to compare, as text
 * @returns {() => boolean}
 */
export function dirtyGuard(root, extra = () => '') {
  // every control has a .value; only a checkbox counts by .checked
  const snap = () =>
    `${[.../** @type {NodeListOf<HTMLInputElement>} */ (root.querySelectorAll('input, textarea, button[data-select]'))].map((n) => (n.type === 'checkbox' ? n.checked : n.value)).join('\u0001')}\u0001${extra()}`;
  const start = snap();
  return () => root.isConnected && snap() !== start;
}

/**
 * A labelled control with an optional hint line.
 * @param {HChild} label
 * @param {HTMLElement} control
 * @param {{ hint?: HChild, wide?: boolean, key?: string | null }} [options] `key` is the value of data-field
 */
export function field(label, control, { hint = null, wide = false, key = null } = {}) {
  return h(
    'div',
    { 'data-part': 'field', 'data-field': key, 'data-wide': wide ? '' : null },
    h('label', { class: 'ez-label', for: control.id || null }, label),
    control,
    hint ? h('p', { 'data-part': 'field-hint' }, hint) : null,
  );
}
/** @param {...HChild} nodes */
export const fieldRow = (...nodes) => h('div', { 'data-part': 'field-row' }, nodes);
/**
 * @param {HChild} title
 * @param {...HChild} nodes
 */
export const sheetSection = (title, ...nodes) => h('section', { 'data-part': 'sheet-section' }, title ? h('h3', {}, title) : null, nodes);
/**
 * The foot of every editing sheet: Delete on the left, Cancel and Save on the right.
 * @param {{ remove?: HTMLElement | null, cancelPart: string, save: HTMLElement, onCancel: () => void }} o
 */
export const sheetFoot = ({ remove = null, cancelPart, save, onCancel }) => [
  remove,
  spacer(),
  h('button', { class: 'ez-btn', type: 'button', 'data-part': cancelPart, onclick: onCancel }, t('common.cancel')),
  save,
];
/** Pushes what follows in a sheet foot to the right. */
export const spacer = () => h('span', { 'data-part': 'sheet-spacer' });
