// Folder picker for a new session: walk the folders ezAI may use, or type a path.

import { claimPopover, placePopover, releasePopover } from '../core/choice-menu.js';
import { errText } from '../core/errors.js';
import { watchPopover } from '../core/popover.js';
import { h, icon, t } from '../core/ui.js';

/** @param {string} p */
const parentOf = (p) => p.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/';

/**
 * @param {HTMLElement} anchor
 * @param {{ client: Client, value?: string | null, onPick: (path: string) => void }} options `value` is the folder to open on
 */
export function openFolderPicker(anchor, { client, value, onPick }) {
  const menu = h('div', { class: 'ez-popover', 'data-part': 'folder-picker', role: 'dialog', 'aria-label': t('newSession.cwd') });
  const input = h('input', {
    class: 'ez-input',
    type: 'text',
    'data-part': 'cwd-input',
    'aria-label': t('newSession.cwdPath'),
    placeholder: t('newSession.cwdPlaceholder'),
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const up = h(
    'button',
    {
      type: 'button',
      class: 'ez-btn',
      'data-size': 'icon',
      'data-part': 'cwd-up',
      title: t('newSession.cwdUp'),
      'aria-label': t('newSession.cwdUp'),
      onclick: () => go(parentOf(input.value.trim() || '/')),
    },
    icon('arrowUp'),
  );
  // the rows open a folder, they select nothing: a group of buttons, no listbox
  const list = h('div', { 'data-part': 'cwd-list', role: 'group', 'aria-label': t('newSession.cwdFolders') });
  const use = h(
    'button',
    { type: 'button', class: 'ez-btn', 'data-variant': 'primary', 'data-part': 'cwd-use', onclick: () => pick(input.value.trim()) },
    t('newSession.cwdUse'),
  );
  menu.append(h('div', { 'data-part': 'cwd-head' }, up, input), list, h('div', { 'data-part': 'cwd-foot' }, use));
  document.body.append(menu);
  anchor.setAttribute('aria-expanded', 'true');

  let alive = true,
    typed = false,
    step = 0;
  input.addEventListener('input', () => {
    typed = true;
  });
  /** @param {string} path */
  async function go(path) {
    input.value = path;
    const mine = ++step;
    // the row that was clicked goes away with the old list
    const within = list.contains(document.activeElement);
    try {
      const entries = await client.request('files.list', { path, showHidden: false });
      if (!alive || mine !== step) return; // a slower answer for an earlier folder
      const dirs = entries.filter((e) => e.type === 'dir' || e.isDir === true);
      list.replaceChildren(
        ...(dirs.length
          ? dirs.map((d) =>
              h(
                'button',
                { type: 'button', 'data-part': 'choice-row', 'data-value': d.path, onclick: () => go(d.path) },
                icon('folder'),
                h('span', { 'data-part': 'choice-main' }, h('span', { 'data-part': 'choice-label' }, d.name)),
              ),
            )
          : [h('p', { 'data-part': 'cwd-empty' }, t('newSession.cwdNoFolders'))]),
      );
    } catch (e) {
      if (!alive || mine !== step) return;
      list.replaceChildren(h('p', { 'data-part': 'cwd-empty', role: 'alert' }, errText(e)));
    }
    if (within && !menu.contains(document.activeElement))
      /** @type {HTMLElement} */ (list.querySelector('[data-part="choice-row"]') ?? input).focus();
    placePopover(menu, anchor, 360);
  }
  /** @param {string} path */
  function pick(path) {
    if (!path) {
      input.focus();
      return;
    }
    close();
    onPick(path);
    anchor.focus?.();
  }

  /** @param {KeyboardEvent} e */
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      anchor.focus?.();
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      pick(input.value.trim());
    }
  });
  const unwatch = watchPopover({ within: () => [menu, anchor], onKey, close });
  function close() {
    if (!alive) return;
    alive = false;
    unwatch();
    menu.remove();
    anchor.setAttribute('aria-expanded', 'false');
    releasePopover(close);
  }
  claimPopover(close);
  placePopover(menu, anchor, 360);
  input.focus();
  (async () => {
    /** @type {string[]} */
    let roots = [];
    try {
      roots = await client.request('files.roots');
    } catch {}
    if (!alive || typed || value) return; // the user already typed a path while the roots loaded
    if (roots[0]) go(roots[0]);
  })();
  if (value) go(value); // a known folder is there at once, so nothing changes under a typing hand
}
