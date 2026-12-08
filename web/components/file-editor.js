// One opened file, as the Files page and the side pane of a session show it.

import { drawMode, indentUnit, languageFor, lineNumbers, measure, newlineIndent, tabEdit } from '../core/code-edit.js';
import { clearDraft, readDraft, writeDraft } from '../core/drafts.js';
import { errText } from '../core/errors.js';
import { fmtBytes, fmtDateTime } from '../core/format.js';
import { recall, remember } from '../core/local.js';
import { resolveFrom } from '../core/paths.js';
import { h, icon, t } from '../core/ui.js';
import { highlightOnce, renderMarkdown } from './session/markdown.js';

/** How long typing has to pause before a large file gets its colours back. */
const LAZY_MS = 200;
const MD_VIEW_KEY = 'ez.editor.md';
/** How long typing has to pause before the unsaved text is kept on this device. */
const DRAFT_MS = 300;

/** @param {unknown} e */
const msg = (e) => t('files.error', { message: errText(e) });

/** Room kept between the caret and the left and right edge when the editor scrolls to it, in px. */
const SIDE = 40;

/**
 * Replaces a range of a text box the way typing does, so undo still works.
 * @param {HTMLTextAreaElement} ta
 * @param {import('../core/code-edit.js').TextEdit} edit
 */
function applyEdit(ta, edit) {
  ta.setSelectionRange(edit.from, edit.to);
  // execCommand is the only way to keep the undo history; where it is refused the text is set directly
  const typed = edit.text ? document.execCommand('insertText', false, edit.text) : edit.from === edit.to || document.execCommand('delete');
  if (!typed) {
    ta.setRangeText(edit.text, edit.from, edit.to, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ta.setSelectionRange(edit.start, edit.end);
}

/**
 * The text box lies over a coloured copy of the same text and is as large as it, so the box around both does all the scrolling.
 * @param {{ text: string, lang: string | null, readOnly: boolean, label: string }} options
 */
function createCodeArea({ text, lang, readOnly, label }) {
  const ta = h('textarea', {
    'data-part': 'editor-textarea',
    spellcheck: 'false',
    autocomplete: 'off',
    autocapitalize: 'off',
    wrap: 'off',
    'aria-label': label,
    // Tab indents here, so how to get out with the keyboard has to be said
    'aria-description': readOnly ? null : t('files.tabHint'),
    readonly: readOnly,
  });
  ta.value = text;
  const gutter = h('pre', { 'data-part': 'editor-gutter', 'aria-hidden': 'true' });
  const paint = h('pre', { 'data-part': 'editor-highlight', class: 'hljs', 'aria-hidden': 'true' });
  const stack = h('div', { 'data-part': 'editor-stack' }, paint, ta);
  const el = h('div', { 'data-part': 'code-editor', 'data-paint': 'text' }, gutter, stack);
  const unit = indentUnit(text);
  let lines = 0;
  /** After Escape the next Tab leaves the editor instead of indenting, so the keyboard never gets stuck here. */
  let leaving = false;
  let frame = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** Measures how wide a character is. */
  const probe = document.createElement('canvas').getContext('2d');

  function colour() {
    frame = 0;
    timer = undefined;
    const html = highlightOnce(ta.value, lang);
    // one more line break: a block does not draw the empty line after a final break, the text box does
    if (html !== null) paint.innerHTML = `${html}\n`;
    el.dataset.paint = html === null ? 'text' : 'code';
  }

  /** Brings line numbers, size and colours in line with the text. `now`: colour before returning (the first draw). */
  function sync(now = false) {
    if (el.dataset.mode === 'plain') return; // once too large a file stays plain, so it does not flip around the limit
    const value = ta.value;
    const size = measure(value);
    const mode = drawMode(value.length, size.lines, !!lang);
    if (mode === 'plain') {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      el.dataset.mode = 'plain';
      ta.removeAttribute('rows');
      gutter.textContent = '';
      paint.textContent = '';
      return;
    }
    el.dataset.mode = 'rich';
    if (size.lines !== lines) {
      lines = size.lines;
      gutter.textContent = lineNumbers(lines);
      ta.rows = lines;
    }
    stack.style.setProperty('--cols', String(size.cols));
    if (mode === 'text') el.dataset.paint = 'text';
    else if (now) colour();
    else if (mode === 'live') {
      // in the same frame as the typed character, so text and colours never differ on screen
      if (!frame) frame = requestAnimationFrame(colour);
    } else {
      // too much to colour per keystroke: show the text as typed, colour when typing pauses
      el.dataset.paint = 'text';
      clearTimeout(timer);
      timer = setTimeout(colour, LAZY_MS);
    }
  }

  /**
   * The text box never scrolls itself, so the box is scrolled to the caret here; line and column are counted, every cell being the same size.
   */
  function follow() {
    if (el.dataset.mode === 'plain' || document.activeElement !== ta || !probe) return;
    const style = getComputedStyle(ta);
    const lineHeight = Number.parseFloat(style.lineHeight);
    if (!Number.isFinite(lineHeight)) return;
    const at = ta.selectionDirection === 'backward' ? ta.selectionStart : ta.selectionEnd;
    const before = ta.value.slice(0, at);
    const lineStart = before.lastIndexOf('\n') + 1;
    const top = Number.parseFloat(style.paddingTop) + (measure(before).lines - 1) * lineHeight;
    if (top < el.scrollTop) el.scrollTop = top - lineHeight;
    else if (top + lineHeight > el.scrollTop + el.clientHeight) el.scrollTop = top + 2 * lineHeight - el.clientHeight;
    probe.font = style.font;
    const gutterWidth = gutter.offsetWidth;
    const left =
      gutterWidth + Number.parseFloat(style.paddingLeft) + measure(ta.value.slice(lineStart, at)).cols * probe.measureText('0').width;
    if (left - SIDE < el.scrollLeft + gutterWidth) el.scrollLeft = Math.max(0, left - gutterWidth - SIDE);
    else if (left + SIDE > el.scrollLeft + el.clientWidth) el.scrollLeft = left + SIDE - el.clientWidth;
  }

  ta.addEventListener('input', () => {
    sync();
    follow();
  });
  // arrow keys, Page Up and the like move the caret after this event
  ta.addEventListener('keydown', () => requestAnimationFrame(follow));
  ta.addEventListener('blur', () => {
    leaving = false;
  });
  ta.addEventListener('keydown', (e) => {
    if (readOnly || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    const wasLeaving = leaving;
    // Shift on its way to Shift+Tab is no new intention
    if (e.key !== 'Shift') leaving = e.key === 'Escape';
    if (e.key === 'Tab') {
      if (wasLeaving) return;
      e.preventDefault();
      const edit = tabEdit(ta.value, ta.selectionStart, ta.selectionEnd, e.shiftKey, unit);
      if (edit) applyEdit(ta, edit);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      const s = ta.selectionStart;
      const typed = newlineIndent(ta.value, s);
      if (typed === '\n') return; // nothing to add: the browser's own Enter does it
      e.preventDefault();
      applyEdit(ta, { from: s, to: ta.selectionEnd, text: typed, start: s + typed.length, end: s + typed.length });
    }
  });
  sync(true);

  return {
    el,
    ta,
    dispose() {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    },
  };
}

/**
 * @typedef {object} FileEditorOptions
 * @property {Client} client
 * @property {string} path absolute path of the file
 * @property {string} [name] shown as the title; the last part of the path by default
 * @property {(dirty: boolean) => void} [onDirty] the file got, or lost, unsaved changes
 * @property {(path: string) => void} [onReveal] shows the file in the Files page; without it there is no such button
 * @property {(path: string) => void} [onPreview] shows an html file as a page; without it there is no such button
 * @property {(path: string) => unknown} [onOpen] opens the file a link in rendered markdown points at; without it such links do nothing
 */
/**
 * @typedef {object} FileEditor
 * @property {HTMLElement} el
 * @property {string} path
 * @property {() => Promise<void>} load reads the file and shows it, with the unsaved text this device kept for it
 * @property {() => Promise<void>} refresh reads a file that changed on disk again, or says so when there are unsaved changes
 * @property {() => boolean} isDirty
 * @property {() => boolean} keepDraft keeps the unsaved text on this device now; false when there is unsaved text that could not be kept
 * @property {() => void} discard drops the unsaved text, also what this device kept of it
 * @property {() => void} focus
 * @property {() => void} dispose the unsaved text stays kept on this device, for the next time the file is opened
 */

/**
 * @param {FileEditorOptions} options
 * @returns {FileEditor}
 */
export function createFileEditor({ client, path, name = path.split('/').pop() || path, onDirty, onReveal, onPreview, onOpen }) {
  let disposed = false;
  let busy = false;
  let wasDirty = false;
  /** What is on disk as far as this editor knows; null until a text file is loaded. @type {{ text: string, mtime: string } | null} */
  let saved = null;
  /** @type {ReturnType<typeof createCodeArea> | null} */
  let area = null;
  let readOnly = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let flash;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let draftTimer;
  /** The user gave the unsaved text up. */
  let dropped = false;

  const title = h('span', { 'data-part': 'editor-title', title: path }, name);
  const dirty = h('span', { class: 'ez-badge', 'data-tone': 'warning', 'data-part': 'editor-dirty', 'data-on': 'false' }, t('files.dirty'));
  const savedMsg = h('span', { class: 'ez-faint', 'data-part': 'editor-saved', 'aria-live': 'polite' });
  const head = h('div', { 'data-part': 'editor-head' }, title);
  const body = h('div', { 'data-part': 'editor-body' });
  const el = h('section', { 'data-part': 'editor-panel', 'aria-label': name }, head, body);

  const isDirty = () => !!area && !!saved && area.ta.value !== saved.text;
  function refreshDirty() {
    const now = isDirty();
    dirty.dataset.on = String(now);
    title.textContent = name + (now ? ' *' : '');
    if (now !== wasDirty) {
      wasDirty = now;
      if (!now) keepDraft(); // back to what is on disk: nothing to keep
      onDirty?.(now);
    }
  }
  /** Keeps the unsaved text where a reload of the page finds it; without unsaved text nothing stays behind. */
  function keepDraft() {
    clearTimeout(draftTimer);
    if (dropped || !area || !saved || readOnly) return true;
    if (isDirty()) return writeDraft(path, { text: area.ta.value, mtime: saved.mtime });
    clearDraft(path);
    return true;
  }
  function discard() {
    dropped = true;
    clearTimeout(draftTimer);
    clearDraft(path);
  }
  /** @param {string} text shown beside the title; a success message goes away by itself */
  function say(text, lasting = false) {
    clearTimeout(flash);
    savedMsg.textContent = text;
    if (text && !lasting) flash = setTimeout(() => say(''), 2000);
  }

  /**
   * @param {string} part
   * @param {IconName | null} ic
   * @param {string} label
   * @param {() => void} fn
   * @param {boolean} [iconOnly]
   */
  const button = (part, ic, label, fn, iconOnly = false) =>
    h(
      'button',
      {
        class: 'ez-btn',
        type: 'button',
        'data-part': part,
        ...(iconOnly ? { 'data-variant': 'ghost', 'data-size': 'icon', title: label, 'aria-label': label } : {}),
        onclick: fn,
      },
      ic ? icon(ic) : null,
      iconOnly ? null : label,
    );
  const reveal = () => (onReveal ? button('editor-reveal', 'folder', t('files.reveal'), () => onReveal(path), true) : null);

  // the file changed on disk after it was read: the user picks whose version stays
  const conflict = h(
    'div',
    { 'data-part': 'editor-conflict', role: 'alert', hidden: true },
    h('span', {}, t('files.changedOnDisk')),
    button('editor-reload', 'reload', t('files.reloadFile'), () => {
      // the version on disk wins: the unsaved text goes, also the copy this device kept
      clearTimeout(draftTimer);
      clearDraft(path);
      load();
    }),
    button('editor-overwrite', null, t('files.overwrite'), () => save(true)),
  );

  async function save(force = false) {
    if (!area || !saved || readOnly || busy) return;
    const content = area.ta.value;
    busy = true;
    try {
      const done = await client.request('files.write', { path, content, ...(force ? {} : { expectedMtime: saved.mtime }) });
      saved = { text: content, mtime: done.mtime };
      conflict.hidden = true;
      say(t('files.saved'));
    } catch (e) {
      if (/** @type {RequestError | null | undefined} */ (e)?.code === 'conflict') {
        conflict.hidden = false;
        say('');
      } else say(msg(e), true);
    } finally {
      busy = false;
    }
    if (disposed) return;
    refreshDirty();
    keepDraft(); // saved: the kept copy goes, unless more was typed while the file was written
  }

  /**
   * @param {string} text
   * @param {OpResults['files.read']} data
   */
  function showText(text, data) {
    const lang = languageFor(name);
    readOnly = data.truncated || !data.writable;
    // text typed before a reload of the page comes back as unsaved changes, over the version it was typed over
    const kept = readOnly ? null : readDraft(path);
    const draft = kept && kept.text !== text ? kept : null;
    if (kept && !draft) clearDraft(path);
    saved = { text, mtime: draft?.mtime ?? data.mtime };
    const code = createCodeArea({ text: draft?.text ?? text, lang, readOnly, label: name });
    area = code;
    code.ta.addEventListener('input', () => {
      say('');
      refreshDirty();
      clearTimeout(draftTimer);
      draftTimer = setTimeout(keepDraft, DRAFT_MS);
    });
    const saveBtn = h(
      'button',
      { class: 'ez-btn', type: 'button', 'data-variant': 'primary', 'data-part': 'editor-save', disabled: readOnly, onclick: () => save() },
      icon('check'),
      t('files.save'),
    );

    // markdown can be read as it will look; the choice is kept for the next markdown file
    const rendered = h('div', { 'data-part': 'editor-rendered', hidden: true }, h('div', { 'data-part': 'md' }));
    // a link to a local file has no address of its own: followed as written it would leave the screen
    /** @param {Event} e */
    const follow = async (e) => {
      const link = e.target instanceof Element ? /** @type {HTMLElement | null} */ (e.target.closest('[data-file]')) : null;
      if (!link) return;
      e.preventDefault();
      try {
        await onOpen?.(resolveFrom(path, link.dataset.file ?? ''));
      } catch (err) {
        if (!disposed) say(msg(err), true);
      }
    };
    rendered.addEventListener('click', follow);
    rendered.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') follow(e);
    });
    const viewBtn = button('editor-view', null, '', () => setView(rendered.hidden ? 'rendered' : 'edit'));
    /** @param {'edit' | 'rendered'} view */
    function setView(view, keep = true) {
      const show = view === 'rendered';
      if (show) renderMarkdown(/** @type {HTMLElement} */ (rendered.firstElementChild), code.ta.value);
      rendered.hidden = !show;
      code.el.hidden = show;
      viewBtn.textContent = t(show ? 'files.viewEdit' : 'files.viewRendered');
      viewBtn.setAttribute('aria-pressed', String(show));
      viewBtn.setAttribute('data-view', view);
      if (keep) remember(MD_VIEW_KEY, view);
    }
    const isMarkdown = lang === 'markdown';
    if (isMarkdown) setView(recall(MD_VIEW_KEY) === 'rendered' ? 'rendered' : 'edit', false);
    const previewBtn =
      onPreview && /\.html?$/i.test(name) ? button('editor-preview', 'globe', t('files.previewPage'), () => onPreview(path)) : null;

    const notices = [
      data.truncated ? t('files.truncated') : !data.writable ? t('files.readOnly') : null,
      code.el.dataset.mode === 'plain' ? t('files.plainMode') : null,
    ].filter((text) => text !== null);
    head.replaceChildren(
      ...[title, dirty, savedMsg, isMarkdown ? viewBtn : null, previewBtn, reveal(), saveBtn].filter((node) => node !== null),
    );
    // a draft of an older version: saving it would undo what changed on disk since
    conflict.hidden = !draft || draft.mtime === data.mtime;
    body.replaceChildren(...notices.map((text) => h('div', { 'data-part': 'editor-notice' }, text)), conflict, code.el, rendered);
    refreshDirty();
  }

  /** @param {OpResults['files.read']} data */
  function showOther(data) {
    head.replaceChildren(...[title, reveal()].filter((node) => node !== null));
    const meta = h(
      'dl',
      { 'data-part': 'file-meta' },
      h('dt', {}, t('files.meta.path')),
      h('dd', { class: 'ez-mono' }, path),
      h('dt', {}, t('files.meta.size')),
      h('dd', {}, fmtBytes(data.size)),
      h('dt', {}, t('files.meta.type')),
      h('dd', {}, data.mime),
      h('dt', {}, t('files.meta.modified')),
      h('dd', {}, fmtDateTime(data.mtime)),
    );
    const isImage = data.mime.startsWith('image/');
    if (isImage && data.content !== undefined) {
      body.replaceChildren(
        h('div', { 'data-part': 'image-preview' }, h('img', { src: `data:${data.mime};base64,${data.content}`, alt: name })),
        meta,
      );
    } else {
      body.replaceChildren(
        h('p', { 'data-part': 'editor-notice' }, isImage && data.truncated ? t('files.truncated') : t('files.binary')),
        meta,
      );
    }
    refreshDirty();
  }

  async function load() {
    if (busy) return;
    busy = true;
    area?.dispose();
    area = null;
    saved = null;
    head.replaceChildren(title);
    body.replaceChildren(h('p', { 'data-part': 'editor-placeholder' }, t('files.loading')));
    try {
      const data = await client.request('files.read', { path });
      if (disposed) return;
      if (data.encoding === 'utf8' && data.content !== undefined) showText(data.content, data);
      else showOther(data);
    } catch (e) {
      if (disposed) return;
      body.replaceChildren(h('p', { 'data-part': 'files-error', role: 'alert' }, msg(e)));
      refreshDirty();
    } finally {
      busy = false;
    }
  }

  async function refresh() {
    if (!saved || busy) return;
    try {
      const now = await client.request('files.stat', { path });
      if (disposed || busy || !saved || now.mtime === saved.mtime) return;
      if (isDirty()) {
        // never over what was typed: the user picks whose version stays
        conflict.hidden = false;
        return;
      }
      const scroller = area?.el;
      const [top, left, focused] = [scroller?.scrollTop ?? 0, scroller?.scrollLeft ?? 0, document.activeElement === area?.ta];
      await load();
      // the same place in the new text, as far as it is still there
      if (disposed || !area) return;
      area.el.scrollTop = top;
      area.el.scrollLeft = left;
      if (focused) area.ta.focus({ preventScroll: true });
    } catch {
      /* gone or unreachable: the next save says so */
    }
  }

  el.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      save();
    }
  });

  return {
    el,
    path,
    load,
    refresh,
    isDirty,
    keepDraft,
    discard,
    focus: () => area?.ta.focus(),
    dispose() {
      keepDraft();
      disposed = true;
      clearTimeout(flash);
      area?.dispose();
    },
  };
}
