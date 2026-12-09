import { confirmDialog, promptDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { fmtBytes } from '../core/format.js';
import { loadLast } from '../core/last-choices.js';
import { emptyState, pageShell } from '../core/page.js';
import { selectField } from '../core/select.js';
import { h, icon, t } from '../core/ui.js';
import { createFileEditor } from './file-editor.js';

/**
 * @typedef {{ path: string, editor: import('./file-editor.js').FileEditor }} OpenFile
 */

/** @param {string} p */
const parentOf = (p) => (p.length > 1 ? p.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/' : '/');
/**
 * @param {string} a
 * @param {string} b
 */
const join = (a, b) => `${a.replace(/\/+$/, '')}/${b}`;

/** @type {View} */
export function filesView(_params, outlet, ctx) {
  const { client, store } = ctx;
  let alive = true;
  /** @type {string[]} */
  let roots = [];
  let root = '';
  let dir = '';
  /** @type {OpenFile | null} */
  let current = null;
  /** @param {unknown} e */
  const msg = (e) => t('files.error', { message: errText(e) });

  // left pane
  const rootSel = selectField({ 'data-part': 'root-select', 'aria-label': t('files.root'), onchange: () => go(rootSel.value) });
  const upBtn = h(
    'button',
    {
      class: 'ez-btn',
      type: 'button',
      'data-size': 'icon',
      'data-part': 'files-up',
      title: t('files.up'),
      'aria-label': t('files.up'),
      onclick: () => {
        if (dir !== root) go(parentOf(dir));
      },
    },
    icon('arrowUp'),
  );
  /**
   * @param {IconName} ic
   * @param {string} label
   * @param {string} part
   * @param {() => void} fn
   */
  const iconBtn = (ic, label, part, fn) =>
    h(
      'button',
      { class: 'ez-btn', type: 'button', 'data-size': 'icon', 'data-part': part, title: label, 'aria-label': label, onclick: fn },
      icon(ic),
    );
  const toolbar = h(
    'div',
    { 'data-part': 'files-toolbar' },
    rootSel,
    upBtn,
    iconBtn('file', t('files.newFile'), 'files-new-file', () => createEntry('file')),
    iconBtn('folder', t('files.newFolder'), 'files-new-folder', () => createEntry('dir')),
  );
  const crumbs = h('nav', { 'data-part': 'breadcrumb', 'aria-label': 'breadcrumb' });
  const list = h('ul', { 'data-part': 'file-list' });
  const tree = h('section', { 'data-part': 'file-tree' }, toolbar, crumbs, list);

  // right pane: there only while a file is open, so a phone does not spend the screen on an empty one
  const editor = h('section', { 'data-part': 'file-editor', hidden: true });
  const view = h('div', { 'data-part': 'files-view' }, tree, editor);
  const page = pageShell(ctx, { key: 'files', title: t('nav.files'), wide: true });
  page.append(view);
  outlet.append(page);

  const isDirty = () => !!current?.editor.isDirty();
  const confirmDiscard = async () =>
    !isDirty() ||
    confirmDialog({ title: t('common.discardTitle'), message: t('files.discard'), confirmLabel: t('common.discard'), danger: true });
  /** @param {BeforeUnloadEvent} e */
  const onBeforeUnload = (e) => {
    // what was typed is kept on this device; only when that fails is the user asked
    if (current && !current.editor.keepDraft()) {
      e.preventDefault();
      e.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', onBeforeUnload);

  function closeEditor() {
    current?.editor.discard();
    current?.editor.dispose();
    current = null;
    editor.replaceChildren();
    editor.hidden = true;
    delete view.dataset.open;
  }

  function renderCrumbs() {
    const rel = dir === root ? [] : dir.slice(root.length).split('/').filter(Boolean);
    /** @type {HTMLElement[]} */
    const nodes = [];
    /**
     * @param {string} label
     * @param {string} path
     * @param {boolean} last
     */
    const mk = (label, path, last) =>
      last
        ? h('span', { 'aria-current': 'page' }, label)
        : h('button', { type: 'button', 'data-part': 'crumb', onclick: () => go(path) }, label);
    nodes.push(mk(root.split('/').filter(Boolean).pop() || '/', root, rel.length === 0));
    let acc = root;
    rel.forEach((seg, i) => {
      acc = join(acc, seg);
      nodes.push(h('span', { 'data-part': 'crumb-sep' }, '/'), mk(seg, acc, i === rel.length - 1));
    });
    crumbs.replaceChildren(...nodes);
    upBtn.disabled = dir === root;
  }

  /** @param {string} path */
  async function go(path) {
    if (!alive) return;
    if (!roots.includes(path) && !path.startsWith(`${root}/`) && path !== root)
      root = roots.find((r) => path === r || path.startsWith(`${r}/`)) ?? path;
    if (roots.includes(path)) {
      root = path;
    }
    dir = path;
    rootSel.value = root;
    await load();
  }

  /** Counts the loads: an answer for a folder the user has left by then is not shown. */
  let loads = 0;
  /** Resolves to whether the folder could be listed. */
  async function load() {
    const mine = ++loads;
    renderCrumbs();
    list.replaceChildren(h('li', { 'data-part': 'files-empty' }, t('files.loading')));
    try {
      const entries = await client.request('files.list', { path: dir, showHidden: true });
      if (alive && mine === loads) renderList(entries);
      return true;
    } catch (e) {
      if (alive && mine === loads) list.replaceChildren(h('li', { 'data-part': 'files-error', role: 'alert' }, msg(e)));
      return false;
    }
  }

  /** @param {FileEntry[]} entries */
  function renderList(entries) {
    if (!entries.length) {
      list.replaceChildren(h('li', {}, emptyState(t('files.empty'), { key: 'files' })));
      return;
    }
    list.replaceChildren(
      ...entries.map((e) => {
        const isDir = e.type === 'dir' || e.isDir === true;
        /**
         * @param {IconName} ic
         * @param {string} label
         * @param {string} part
         * @param {() => void} fn
         */
        const act = (ic, label, part, fn) =>
          h(
            'button',
            {
              class: 'ez-btn',
              type: 'button',
              'data-variant': 'ghost',
              'data-size': 'icon',
              'data-part': part,
              title: label,
              'aria-label': `${label}: ${e.name}`,
              onclick: (ev) => {
                ev.stopPropagation();
                fn();
              },
            },
            icon(ic),
          );
        return h(
          'li',
          {
            'data-part': 'file-row',
            'data-type': isDir ? 'dir' : e.type,
            'data-name': e.name,
            'data-current': current?.path === e.path ? 'true' : null,
          },
          h(
            'button',
            {
              type: 'button',
              'data-part': 'file-open',
              'aria-current': current?.path === e.path ? 'true' : null,
              onclick: async () => {
                if (!isDir) return openFile(e);
                if (await confirmDiscard()) go(e.path);
              },
            },
            icon(isDir ? 'folder' : 'file'),
            h('span', { 'data-part': 'file-name' }, e.name),
            isDir ? null : h('span', { 'data-part': 'file-size' }, fmtBytes(e.size)),
          ),
          h(
            'span',
            { 'data-part': 'file-row-actions' },
            act('edit', t('files.rename'), 'file-rename', () => renameEntry(e)),
            act('trash', t('files.delete'), 'file-delete', () => deleteEntry(e)),
          ),
        );
      }),
    );
  }

  /** @param {'file' | 'dir'} kind */
  async function createEntry(kind) {
    const name = await promptDialog({
      title: t(kind === 'file' ? 'files.newFile' : 'files.newFolder'),
      label: t(kind === 'file' ? 'files.promptNewFile' : 'files.promptNewFolder'),
      value: '',
    });
    if (!name?.trim()) return;
    const path = join(dir, name.trim());
    try {
      if (kind === 'file') await client.request('files.write', { path, content: '' });
      else await client.request('files.mkdir', { path });
      await load();
      if (kind === 'file') openFile({ name: name.trim(), path });
    } catch (e) {
      list.prepend(h('li', { 'data-part': 'files-error', role: 'alert' }, msg(e)));
    }
  }

  /** @param {FileEntry} e */
  async function renameEntry(e) {
    const name = await promptDialog({ title: t('files.rename'), label: t('files.promptRename'), value: e.name });
    if (!name?.trim() || name === e.name) return;
    if (current?.path === e.path && !(await confirmDiscard())) return;
    try {
      await client.request('files.rename', { from: e.path, to: join(parentOf(e.path), name.trim()) });
      if (current?.path === e.path) closeEditor();
      await load();
    } catch (err) {
      list.prepend(h('li', { 'data-part': 'files-error', role: 'alert' }, msg(err)));
    }
  }

  /** @param {FileEntry} e */
  async function deleteEntry(e) {
    if (
      !(await confirmDialog({
        title: t('files.deleteTitle'),
        message: t('files.confirmDelete', { name: e.name }),
        confirmLabel: t('files.delete'),
        danger: true,
      }))
    )
      return;
    try {
      await client.request('files.delete', { path: e.path });
      if (current?.path === e.path) closeEditor();
      await load();
    } catch (err) {
      list.prepend(h('li', { 'data-part': 'files-error', role: 'alert' }, msg(err)));
    }
  }

  /** @param {Pick<FileEntry, 'name' | 'path'>} entry */
  async function openFile(entry) {
    if (!(await confirmDiscard()) || !alive) return;
    await showEditor(entry);
  }
  /**
   * Replaces the open file without asking.
   * @param {Pick<FileEntry, 'name' | 'path'>} entry
   */
  async function showEditor(entry) {
    current?.editor.discard();
    current?.editor.dispose();
    const opened = { path: entry.path, editor: createFileEditor({ client, path: entry.path, name: entry.name, onOpen: openLinked }) };
    current = opened;
    editor.replaceChildren(opened.editor.el);
    editor.hidden = false;
    view.dataset.open = '';
    markCurrent();
    await opened.editor.load();
  }
  function markCurrent() {
    const name = current && parentOf(current.path) === dir ? current.path.split('/').pop() : null;
    for (const li of list.children) {
      if (!(li instanceof HTMLElement)) continue;
      const on = name != null && li.dataset.name === name;
      if (on) li.dataset.current = 'true';
      else delete li.dataset.current;
      const open = li.querySelector('[data-part="file-open"]');
      if (on) open?.setAttribute('aria-current', 'true');
      else open?.removeAttribute('aria-current');
    }
  }

  /**
   * A file that a link in the open file points at: shown in its own folder.
   * @param {string} path
   */
  async function openLinked(path) {
    const file = await client.request('files.resolve', { path });
    if (!alive || !(await confirmDiscard()) || !alive) return;
    const folder = parentOf(file.path);
    if (folder !== dir) await go(folder);
    if (alive) await showEditor({ name: file.path.split('/').pop() ?? file.path, path: file.path });
  }

  closeEditor();
  (async () => {
    try {
      roots = await client.request('files.roots');
    } catch (e) {
      list.replaceChildren(h('li', { 'data-part': 'files-error', role: 'alert' }, msg(e)));
      return;
    }
    if (!alive) return;
    const [first] = roots;
    if (first === undefined) {
      list.replaceChildren(h('li', { 'data-part': 'files-empty' }, t('files.noRoots')));
      return;
    }
    rootSel.setOptions(roots.map((r) => ({ value: r, label: r, short: r.split('/').filter(Boolean).slice(-2).join('/') || r })));
    root = first;
    dir = root;
    // "#/files?path=…" (the editor's button in a session) opens that file in its folder; else the folder used last
    const wanted = new URLSearchParams(location.hash.split('?')[1] ?? '').get('path') ?? '';
    const last = wanted ? parentOf(wanted) : ((await loadLast(store)).cwd ?? '');
    if (!alive) return;
    const match = last ? roots.find((r) => last === r || last.startsWith(`${r}/`)) : null;
    if (match) {
      root = match;
      dir = last.replace(/\/+$/, '');
    }
    rootSel.value = root;
    const listed = await load();
    if (!listed && dir !== root) {
      // the folder used last is gone: unless the user went elsewhere meanwhile, show the root
      if (dir === last.replace(/\/+$/, '')) await go(root);
    } else if (wanted && match && alive) await openFile({ name: wanted.split('/').pop() ?? wanted, path: wanted });
  })();

  return () => {
    alive = false;
    current?.editor.dispose();
    window.removeEventListener('beforeunload', onBeforeUnload);
  };
}
