// The template every page of the sidebar but Files shares: one column with a head, rows, and the empty state.

import { openMenu } from './dialogs.js';
import { h, icon } from './ui.js';

/**
 * The page and its head: the title and the actions on the right. The shell's own title row hides.
 * @param {ViewContext} ctx
 * @param {{ key: string, title: string, actions?: HChild[] }} o
 * @returns {HTMLDivElement}
 */
export function pageShell(ctx, { key, title, actions = [] }) {
  ctx.setHeader('');
  const shown = actions.filter((a) => a != null && a !== false);
  return h(
    'div',
    { 'data-part': 'page', 'data-page': key },
    h(
      'header',
      { 'data-part': 'page-head' },
      h('div', { 'data-part': 'page-title' }, h('h1', {}, title)),
      shown.length ? h('div', { 'data-part': 'page-actions' }, shown) : null,
    ),
  );
}

/** The line under the head where a page says what went wrong; empty, it takes no room. */
export const pageError = () => h('p', { class: 'ez-error', role: 'alert', 'data-part': 'page-error' });

/**
 * The one filled button of a page.
 * @param {string} part
 * @param {string} label
 * @param {() => void} onclick
 */
export const primaryAction = (part, label, onclick) =>
  h('button', { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': part, onclick }, icon('plus'), label);

/**
 * @param {string} part
 * @param {IconName} name
 * @param {string} label also the tooltip
 * @param {() => void} onclick
 */
export const iconAction = (part, name, label, onclick) =>
  h(
    'button',
    {
      class: 'ez-btn',
      'data-variant': 'ghost',
      'data-size': 'icon',
      type: 'button',
      'data-part': part,
      'aria-label': label,
      title: label,
      onclick,
    },
    icon(name),
  );

/**
 * The "…" button of a row.
 * @param {string} part
 * @param {string} label
 * @param {() => import('./dialogs.js').MenuItem[]} items
 */
export function moreAction(part, label, items) {
  const b = iconAction(part, 'more', label, () => openMenu(b, items()));
  b.setAttribute('aria-haspopup', 'menu');
  b.setAttribute('aria-expanded', 'false');
  b.dataset.menuAlign = 'end';
  return b;
}

/**
 * A box of rows with a line above the first.
 * @param {string} part
 * @param {...HChild} children
 */
export const rowList = (part, ...children) => h('div', { class: 'ez-rows', 'data-part': part }, children);

/**
 * One row: a lead (switch, dot or icon), a title, one line of detail, one meta line, then what sits at the end and the
 * actions. `extra` takes the full width under it.
 * @param {{ part: string, attrs?: Record<string, string | null>, lead: HChild, title: HTMLElement, detail?: HTMLElement | null,
 *   meta?: HTMLElement | null, aside?: HChild, actions?: HChild[], extra?: HChild, tag?: 'article' | 'div' }} o
 */
export function listRow({
  part,
  attrs = {},
  lead,
  title,
  detail = null,
  meta = null,
  aside = null,
  actions = [],
  extra = null,
  tag = 'article',
}) {
  title.classList.add('ez-row-title');
  detail?.classList.add('ez-row-detail');
  meta?.classList.add('ez-row-meta');
  return h(
    tag,
    { class: 'ez-row', 'data-part': part, ...attrs },
    h('div', { class: 'ez-row-lead' }, lead),
    h('div', { class: 'ez-row-main' }, title, detail, meta),
    aside ? h('div', { class: 'ez-row-aside' }, aside) : null,
    h('div', { 'data-part': 'row-actions' }, actions),
    extra ? h('div', { class: 'ez-row-extra' }, extra) : null,
  );
}

/**
 * The lead of a row that has no switch.
 * @param {IconName} name
 */
export const rowIcon = (name) => h('span', { class: 'ez-row-icon' }, icon(name));

/**
 * Parts of a meta line, with commas between the ones that are there.
 * @param {HChild[]} parts
 * @returns {HChild[]}
 */
export function joinMeta(parts) {
  /** @type {HChild[]} */
  const out = [];
  for (const p of parts) {
    if (p == null || p === false || p === '') continue;
    if (out.length) out.push(', ');
    out.push(p);
  }
  return out;
}

/**
 * What a page or section shows while it has nothing: one short sentence. The page's own primary action stays in the head and
 * is never repeated here; `actions` are only for what the head does not have, such as starting Ollama.
 * @param {string} text
 * @param {{ key?: string | null, actions?: HChild[] }} [o]
 */
export function emptyState(text, { key = null, actions = [] } = {}) {
  const shown = actions.filter((a) => a != null && a !== false);
  return h(
    'div',
    { 'data-part': 'page-empty', 'data-empty': key },
    h('p', {}, text),
    shown.length ? h('div', { 'data-part': 'page-empty-actions' }, shown) : null,
  );
}

/**
 * The switch that leads a row. It flips at once, and when the request fails it shows what the daemon last accepted.
 * @param {{ part: string, label: string, checked: boolean, toggle: (on: boolean) => Promise<unknown>, fail: (e: unknown) => void }} o
 */
export function rowSwitch({ part, label, checked, toggle, fail }) {
  let saved = checked;
  let pending = 0;
  const input = h('input', {
    class: 'ez-switch',
    type: 'checkbox',
    role: 'switch',
    'data-part': part,
    'aria-label': label,
    checked,
    onchange: async () => {
      const on = input.checked;
      pending += 1;
      try {
        await toggle(on);
        saved = on;
      } catch (e) {
        fail(e);
      } finally {
        pending -= 1;
      }
      // while a flip is still on its way it decides; after the last one the switch shows what the daemon has
      if (!pending) input.checked = saved;
    },
  });
  return input;
}

/**
 * What a row's switch shows now, a flip still on its way included, so an editor opened right after a flip starts from it.
 * @param {Element | null | undefined} el
 * @param {boolean} fallback
 */
export const switchShows = (el, fallback) => (el instanceof HTMLInputElement ? el.checked : fallback);

/**
 * The Delete item of a row's "…" menu. When the user says no, the focus goes back to the menu button.
 * @param {string} label
 * @param {() => Promise<boolean>} remove
 * @param {() => HTMLElement | null | undefined} menuButton
 * @param {(e: unknown) => void} fail
 * @returns {import('./dialogs.js').MenuItem}
 */
export const removeItem = (label, remove, menuButton, fail) => ({
  label,
  danger: true,
  onSelect: () =>
    remove()
      .then((gone) => {
        if (!gone) menuButton()?.focus();
      })
      .catch(fail),
});

/**
 * A path as a row shows it: the home folder as ~ and the middle of a long one left out. The whole path goes in a tooltip.
 * @param {string} path
 */
export function shortPath(path) {
  const home = path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
  const parts = home.split('/').filter(Boolean);
  if (parts.length <= 3) return home;
  return `${home.startsWith('~') ? '~/' : '/'}…/${parts.slice(-2).join('/')}`;
}
