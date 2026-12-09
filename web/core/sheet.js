// The sheet where things are added and edited: a panel on the right, the whole screen on a phone.
// Not a <dialog>: the app's menus live on <body> and have to stay reachable above it.

import { confirmDialog } from './dialogs.js';
import { errText } from './errors.js';
import { guardLeave, h, icon, t } from './ui.js';

/** @type {Sheet | null} the one open sheet */
let current = null;
let seq = 0;
let hints = 0;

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
 * A labelled control with an optional hint line, which a screen reader reads with the control.
 * @param {HChild} label
 * @param {HTMLElement} control the input, or a box with the input and its buttons
 * @param {{ hint?: HChild, wide?: boolean, key?: string | null }} [options] `key` is the value of data-field
 */
export function field(label, control, { hint = null, wide = false, key = null } = {}) {
  const input = control.querySelector('input, textarea, select') ?? control;
  const hintId = hint ? `ez-hint-${++hints}` : null;
  if (hintId) input.setAttribute('aria-describedby', hintId);
  return h(
    'div',
    { 'data-part': 'field', 'data-field': key, 'data-wide': wide ? '' : null },
    h('label', { class: 'ez-label', for: input.id || null }, label),
    control,
    hintId ? h('p', { 'data-part': 'field-hint', id: hintId }, hint) : null,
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

/**
 * Asks before something is deleted, then deletes it. False when the user said no; a failed request throws.
 * @param {{ title: string, message: string, label: string, request: () => Promise<unknown> }} o
 * @returns {Promise<boolean>}
 */
export async function confirmRemove({ title, message, label, request }) {
  if (!(await confirmDialog({ title, message, confirmLabel: label, danger: true }))) return false;
  await request();
  return true;
}

// spelled out, so the theming docs and their test find every part
const EDIT_PARTS = {
  memory: { form: 'memory-form', save: 'memory-save', cancel: 'memory-cancel', remove: 'memory-delete', enabled: 'memory-enabled-input' },
  prompt: { form: 'prompt-form', save: 'prompt-save', cancel: 'prompt-cancel', remove: 'prompt-delete' },
  skill: { form: 'skill-form', save: 'skill-save', cancel: 'skill-cancel', remove: 'skill-delete', enabled: 'skill-enabled-input' },
  mcp: { form: 'mcp-form', save: 'mcp-save', cancel: 'mcp-cancel', remove: 'mcp-delete', enabled: 'mcp-enabled-input' },
  agent: { form: 'agent-form', save: 'agent-save', cancel: 'agent-cancel', remove: 'agent-delete' },
  routine: { form: 'routine-form', save: 'routine-save', cancel: 'routine-cancel', remove: 'routine-delete' },
};

/**
 * @typedef {object} EditSheetOptions
 * @property {keyof typeof EDIT_PARTS} part data-sheet, and the prefix of the parts of its form and buttons
 * @property {string} [formPart] data-part of the form, `<part>-form` by default
 * @property {string} title
 * @property {HChild[]} body the fields; the accounts, the switch and the message line follow
 * @property {string} saveLabel
 * @property {{ node: HTMLElement, value: () => AccountScope | null }} [scope] the accounts it applies to
 * @property {{ label: string, checked: boolean }} [enabled] the "on" switch, `<part>-enabled-input`
 * @property {{ label: string, run: () => Promise<boolean> }} [remove] Delete in the foot; `run` is false when the user said no
 * @property {(extra: { scope: AccountScope, enabled: boolean }) => Promise<unknown>} submit throws to keep the sheet open
 * @property {() => unknown} [extraState] more state the dirty check compares
 * @property {() => HTMLElement | null | undefined} [refocus] what gets the focus back when the sheet closes
 * @property {() => unknown} [done] after a save or delete closed the sheet
 */

/**
 * The sheet every page edits its items in: fields, then the accounts and the switch, the message line, and Delete, Cancel and
 * Save. It asks before typed text is thrown away and keeps Save off while a save is on its way.
 * @param {EditSheetOptions} o
 * @returns {{ sheet: Sheet, msg: HTMLElement }}
 */
export function editSheet(o) {
  const parts = EDIT_PARTS[o.part];
  const msg = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sheet-msg' });
  const save = h('button', { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': parts.save }, o.saveLabel);
  const enabledPart = /** @type {{ enabled?: string }} */ (parts).enabled ?? null;
  const enabled = o.enabled
    ? h('input', { class: 'ez-switch', type: 'checkbox', role: 'switch', 'data-part': enabledPart, checked: o.enabled.checked })
    : null;
  const remove = o.remove;
  const del = remove
    ? h(
        'button',
        {
          class: 'ez-btn',
          'data-variant': 'danger',
          type: 'button',
          'data-part': parts.remove,
          onclick: async () => {
            msg.textContent = '';
            try {
              if (!(await remove.run())) return;
              sheet.close();
              o.done?.();
            } catch (e) {
              msg.textContent = errText(e);
            }
          },
        },
        remove.label,
      )
    : null;
  let guard = () => false;
  const sheet = openSheet({
    title: o.title,
    part: o.part,
    formPart: o.formPart ?? parts.form,
    guard: () => guard(),
    body: [
      ...o.body,
      o.scope?.node ?? null,
      enabled && o.enabled ? h('label', { class: 'ez-check', 'data-part': 'sheet-enabled' }, enabled, o.enabled.label) : null,
      msg,
    ],
    foot: sheetFoot({ remove: del, cancelPart: parts.cancel, save, onCancel: () => sheet.close() }),
    onClose: () => o.refocus?.()?.focus(),
    onSubmit: async () => {
      if (save.disabled) return; // a disabled Save stops Enter and clicks, not a requestSubmit()
      msg.textContent = '';
      const scope = o.scope ? o.scope.value() : 'all';
      if (!scope) {
        msg.textContent = t('common.scope.pick');
        return;
      }
      save.disabled = true;
      try {
        await o.submit({ scope, enabled: enabled?.checked ?? true });
      } catch (e) {
        save.disabled = false;
        msg.textContent = errText(e);
        return;
      }
      sheet.close();
      o.done?.();
    },
  });
  guard = dirtyGuard(sheet.body, o.extraState);
  return { sheet, msg };
}
