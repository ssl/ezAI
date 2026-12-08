// The pane next to the chat, with a draggable divider: the side browser and the files opened from the chat, as tabs.

import { confirmDialog } from '../../core/dialogs.js';
import { paneKey, readTabs, writeTabs } from '../../core/drafts.js';
import { recall, remember } from '../../core/local.js';
import { guardLeave, h, icon, navigate, t } from '../../core/ui.js';
import { createFileEditor } from '../file-editor.js';
import { createBrowserPane, desktop } from './browser-pane.js';

const MIN_WIDTH = 320;
const WIDTH_KEY = 'ez.pane.width';

/**
 * When a tool call that names a watched file is done, the file may have changed.
 * @param {(path: string) => boolean} watched
 * @param {(path: string) => void} changed
 * @returns {(part: MessagePart) => void} takes every tool part of the session
 */
export function createToolWatch(watched, changed) {
  /** The file of each call that still runs, by the id of the call. @type {Map<string, string>} */
  const running = new Map();
  return (part) => {
    if (part.type === 'tool_use') {
      const input = typeof part.input === 'object' && part.input !== null ? /** @type {Record<string, unknown>} */ (part.input) : {};
      const path = input.file_path ?? input.path ?? input.notebook_path;
      if (typeof path === 'string' && watched(path)) running.set(part.toolUseId, path);
    } else if (part.type === 'tool_result') {
      const path = running.get(part.toolUseId);
      running.delete(part.toolUseId);
      if (path !== undefined) changed(path);
    }
  };
}

/**
 * The tab a key moves the focus to from `at`; -1 for any other key, or when the focus is not on a tab.
 * @param {string} key
 * @param {number} at
 * @param {number} count
 */
export function tabStep(key, at, count) {
  if (at < 0 || at >= count) return -1;
  if (key === 'ArrowRight') return (at + 1) % count;
  if (key === 'ArrowLeft') return (at - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return -1;
}

/**
 * @typedef {object} SidePaneOptions
 * @property {Client} client
 * @property {string} sid
 * @property {HTMLElement} layout the element that holds the chat and, when open, the pane
 * @property {() => void} onToggle
 */

/** @param {SidePaneOptions} options */
export function createSidePane({ client, sid, layout, onToggle }) {
  const openKey = paneKey(sid);
  const PANE_ID = 'ez-side-pane';
  /** @type {import('./browser-pane.js').BrowserPane | null} */
  let pane = null;
  /** @type {(() => void)[]} */
  const offs = [];

  /** @param {number} w */
  const clamp = (w) => Math.max(MIN_WIDTH, Math.min(w, layout.clientWidth - MIN_WIDTH));
  /** @param {number} w 0 gives the default width */
  const applyWidth = (w) => {
    if (w) layout.style.setProperty('--pane-w', `${clamp(w)}px`);
    else layout.style.removeProperty('--pane-w');
    tellWidth();
  };
  /** The width of the pane's column, which is what `--pane-w` sets: the pane and the gap before it. */
  const paneWidth = () => (frame ? frame.getBoundingClientRect().width + (Number.parseFloat(getComputedStyle(frame).marginLeft) || 0) : 0);
  /** A focusable separator reports where it stands, in pixels of pane width. */
  const tellWidth = () => {
    if (!frame) return;
    resizer.setAttribute('aria-valuemin', String(MIN_WIDTH));
    resizer.setAttribute('aria-valuemax', String(Math.max(MIN_WIDTH, Math.round(layout.clientWidth - MIN_WIDTH))));
    resizer.setAttribute('aria-valuenow', String(Math.round(paneWidth())));
  };

  const resizer = h('div', {
    'data-part': 'pane-resizer',
    role: 'separator',
    'aria-orientation': 'vertical',
    'aria-controls': PANE_ID,
    tabindex: '0',
    'aria-label': t('browser.resize'),
    title: t('browser.resize'),
  });
  resizer.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    resizer.setPointerCapture(e.pointerId);
    layout.dataset.resizing = 'true'; // the native browser view hides while dragging, or it would swallow the pointer
  });
  resizer.addEventListener('pointermove', (e) => {
    if (layout.dataset.resizing !== 'true') return;
    applyWidth(layout.getBoundingClientRect().right - e.clientX);
  });
  /** @param {PointerEvent} e */
  const endDrag = (e) => {
    if (layout.dataset.resizing !== 'true') return;
    delete layout.dataset.resizing;
    try {
      resizer.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    const w = Math.round(paneWidth());
    if (w) remember(WIDTH_KEY, String(w));
  };
  resizer.addEventListener('pointerup', endDrag);
  resizer.addEventListener('pointercancel', endDrag);
  resizer.addEventListener('dblclick', () => {
    applyWidth(0);
    remember(WIDTH_KEY, null);
  });
  resizer.addEventListener('keydown', (e) => {
    /** @type {Record<string, () => number>} */
    const to = {
      ArrowLeft: () => paneWidth() + 32,
      ArrowRight: () => paneWidth() - 32,
      Home: () => MIN_WIDTH,
      End: () => layout.clientWidth,
    };
    const next = to[e.key];
    if (!next) return;
    e.preventDefault();
    const w = clamp(next());
    applyWidth(w);
    remember(WIDTH_KEY, String(w));
  });

  /**
   * The editors outlive the pane: hiding it keeps what was typed.
   * @typedef {{ path: string, name: string, editor: import('../file-editor.js').FileEditor }} OpenFile
   */
  /** @type {OpenFile[]} */
  const files = [];
  /** Path of the file on show; null shows the browser. @type {string | null} */
  let shown = null;
  /** @type {HTMLElement | null} */
  let frame = null;
  const strip = h('div', { 'data-part': 'side-tabs', role: 'tablist', 'aria-label': t('pane.tabs') });
  const tabButtons = () => /** @type {HTMLElement[]} */ ([...strip.querySelectorAll('[role="tab"]')]);
  strip.addEventListener('keydown', (e) => {
    const tabs = tabButtons();
    const to = tabStep(e.key, tabs.indexOf(/** @type {HTMLElement} */ (e.target)), tabs.length);
    if (to < 0) return;
    e.preventDefault();
    tabs[to]?.focus();
  });
  const stage = h('div', { 'data-part': 'side-stage' });
  /** @type {OpenFile | null} */
  let staged = null;
  const d = desktop();

  /**
   * @param {string} label
   * @param {boolean} active
   * @param {() => void} select
   * @param {(() => void) | null} close
   * @param {{ kind: string, dirty?: boolean, title?: string }} info
   */
  const tab = (label, active, select, close, info) =>
    h(
      'div',
      {
        'data-part': 'side-tab',
        'data-kind': info.kind,
        'data-active': String(active),
        'data-dirty': String(!!info.dirty),
        role: 'presentation',
      },
      h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': String(active),
          // one stop for the Tab key: the tab on show; the arrows reach the others
          tabindex: active ? '0' : '-1',
          'data-part': 'side-tab-select',
          title: info.title ?? label,
          onclick: select,
        },
        h('span', {}, info.dirty ? `${label} *` : label),
      ),
      close
        ? h(
            'button',
            {
              type: 'button',
              'data-part': 'side-tab-close',
              'aria-label': t('pane.closeFile', { name: label }),
              title: t('browser.closeTab'),
              onclick: close,
            },
            icon('x'),
          )
        : null,
    );

  const keepTabs = () => writeTabs(sid, { paths: files.map((f) => f.path), active: shown });

  /** Without open files the pane is the browser alone. */
  function paint() {
    if (!frame) return;
    // on the web there is no browser to switch to: with a file open, the files are all there is
    if (!d && shown === null && files[0]) shown = files[0].path;
    const file = files.find((f) => f.path === shown) ?? null;
    if (!file) shown = null;
    strip.hidden = files.length === 0;
    // redrawing the tabs must not take the focus from a keyboard user
    const focused = tabButtons().indexOf(/** @type {HTMLElement} */ (document.activeElement));
    strip.replaceChildren(
      ...(d ? [tab(t('browser.title'), !file, () => show(null), null, { kind: 'browser' })] : []),
      ...files.map((f) =>
        tab(
          f.name,
          f === file,
          () => show(f.path),
          () => closeFile(f.path),
          { kind: 'file', dirty: f.editor.isDirty(), title: f.path },
        ),
      ),
      // the browser has its own hide button; a file on show covers it
      ...(file
        ? [
            h('span', { 'data-part': 'side-tabs-space' }),
            h(
              'button',
              {
                type: 'button',
                class: 'ez-btn',
                'data-variant': 'ghost',
                'data-size': 'icon',
                'data-part': 'side-close',
                'aria-label': t('pane.hide'),
                title: t('pane.hide'),
                onclick: () => set(false),
              },
              icon('x'),
            ),
          ]
        : []),
    );
    if (focused >= 0) tabButtons()[Math.min(focused, tabButtons().length - 1)]?.focus();
    // the browser stays in the page while a file is on show: hidden, its stage has no size, so the native view steps aside
    if (pane) pane.el.hidden = !!file;
    // only when it changes: taking an editor out and putting it back would take the caret out of it
    if (staged !== file) stage.replaceChildren(...(file ? [file.editor.el] : []));
    staged = file;
    stage.hidden = !file;
  }

  /** @param {string | null} path the file to show; null for the browser */
  function show(path) {
    shown = path;
    paint();
    keepTabs();
    const file = files.find((f) => f.path === path);
    file?.editor.refresh();
    file?.editor.focus();
  }

  /** @param {string} path */
  async function closeFile(path) {
    const at = files.findIndex((f) => f.path === path);
    const file = files[at];
    if (!file) return;
    if (
      file.editor.isDirty() &&
      !(await confirmDialog({
        title: t('common.discardTitle'),
        message: t('files.discard'),
        confirmLabel: t('common.discard'),
        danger: true,
      }))
    )
      return;
    file.editor.discard();
    file.editor.dispose();
    files.splice(files.indexOf(file), 1);
    if (shown === path) shown = (files[at] ?? files[at - 1])?.path ?? null;
    keepTabs();
    // the last file closed on the web leaves nothing to look at
    if (!files.length && !d) set(false);
    else paint();
  }

  /** @param {string} path */
  const createEditor = (path) =>
    createFileEditor({
      client,
      path,
      onDirty: () => paint(),
      onReveal: (p) => navigate(`/files?path=${encodeURIComponent(p)}`),
      onPreview: (p) => previewFile(p).catch(() => {}),
      onOpen: async (p) => showFile(await client.request('files.resolve', { path: p })),
    });

  /**
   * @param {string} path
   * @param {boolean} [front] show it; false adds the tab behind what is on show
   */
  function openFile(path, front = true) {
    let file = files.find((f) => f.path === path);
    if (!file) {
      const editor = createEditor(path);
      file = { path, name: path.split('/').pop() || path, editor };
      files.push(file);
      editor.load();
    } else if (front) file.editor.refresh();
    if (front || (!d && shown === null)) shown = path;
    keepTabs();
    if (frame) paint();
    else set(true);
  }

  /**
   * An editor without unsaved changes shows the new text.
   * @param {string} [path] only this file; all of them by default
   */
  function refreshFiles(path) {
    for (const f of files) if (path === undefined || f.path === path) f.editor.refresh();
  }
  const noteTool = createToolWatch((path) => files.some((f) => f.path === path), refreshFiles);

  /**
   * In the side browser in the desktop app, in a new tab on the web.
   * @param {string} url
   */
  async function showUrl(url) {
    if (!d) {
      // the daemon serves /preview with `frame-ancestors 'none'`, so a frame inside the pane would stay empty
      window.open(url, '_blank', 'noopener');
      return;
    }
    shown = null;
    if (frame) paint();
    else set(true);
    await pane?.openUrl?.(url);
  }

  /** @param {string} path */
  const previewFile = async (path) => showUrl(location.origin + (await client.request('files.preview', { path })).url);

  /** @param {boolean} open */
  function set(open) {
    if (open && !frame) {
      pane = createBrowserPane({ client, sid, onClose: () => set(false) });
      frame = h('div', { 'data-part': 'side-pane', id: PANE_ID }, strip, pane.el, stage);
      layout.append(frame, resizer);
      layout.dataset.pane = 'open';
      applyWidth(Number(recall(WIDTH_KEY)) || 0);
      paint();
    } else if (!open && frame) {
      pane?.dispose();
      frame.remove();
      resizer.remove();
      pane = null;
      frame = null;
      delete layout.dataset.pane;
      delete layout.dataset.resizing;
    }
    remember(openKey, open ? '1' : null);
    onToggle();
  }

  // a reload keeps typed text as a draft on this device; the user is asked only when that fails
  /** @param {BeforeUnloadEvent} e */
  const onBeforeUnload = (e) => {
    if (files.filter((f) => !f.editor.keepDraft()).length) {
      e.preventDefault();
      e.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  // the room for the pane follows the window
  window.addEventListener('resize', tellWidth);
  offs.push(() => window.removeEventListener('resize', tellWidth));
  // leaving the screen drops the editors, so with unsaved text the user decides first
  offs.push(
    guardLeave(() => {
      const dirty = files.filter((f) => f.editor.isDirty());
      if (!dirty.length) return true;
      return confirmDialog({
        title: t('common.discardTitle'),
        message: t('files.discard'),
        confirmLabel: t('common.discard'),
        danger: true,
      }).then((yes) => {
        if (yes) for (const f of dirty) f.editor.discard();
        return yes;
      });
    }),
  );
  // another program may have changed the file on show while the window was away
  const onFocus = () => files.find((f) => f.path === shown)?.editor.refresh();
  window.addEventListener('focus', onFocus);

  const kept = readTabs(sid);
  for (const path of kept.paths) {
    const editor = createEditor(path);
    files.push({ path, name: path.split('/').pop() || path, editor });
    editor.load();
  }
  shown = kept.active;
  if (!d && files.length && recall(openKey)) set(true);

  if (d) {
    if (recall(openKey)) set(true);
    // the app owns the views, so Claude's browser tool asks the pane to open or add a tab
    client.request('browser.hello').catch(() => {});
    /**
     * @template {{ sid: string }} E
     * @param {(e: E) => void} fn
     * @returns {(e: E) => void}
     */
    const mine = (fn) => (e) => {
      if (e.sid === sid) fn(e);
    };
    offs.push(
      client.on('reconnected', () => client.request('browser.hello').catch(() => {})),
      client.on(
        'browser.wantPane',
        mine(() => {
          if (!frame) set(true);
        }),
      ),
      client.on(
        'browser.wantTab',
        mine((e) => {
          if (!frame) set(true);
          pane?.wantTab?.(e.tabId);
        }),
      ),
      client.on(
        'browser.active',
        mine((e) => d.activate(sid, e.tabId)),
      ),
      client.on(
        'browser.wantClose',
        mine((e) => d.closeTab(sid, e.tabId)),
      ),
    );
  }

  /**
   * Text opens in an editor tab; a page, picture or pdf as a preview. An html file gets both, its source in a tab behind the page.
   * @param {Pick<OpResults['files.resolve'], 'path' | 'kind'>} file
   */
  async function showFile(file) {
    if (file.kind === 'text' || file.kind === 'binary') return openFile(file.path);
    if (file.kind === 'html') openFile(file.path, false);
    await previewFile(file.path);
  }

  return {
    isOpen: () => !!frame,
    toggle: () => set(!frame),
    showFile,
    refreshFiles,
    noteTool,
    dispose() {
      for (const off of offs) off();
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('focus', onFocus);
      for (const f of files) f.editor.dispose();
      pane?.dispose();
    },
  };
}
