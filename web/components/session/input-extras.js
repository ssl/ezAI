// Pasted, dropped and picked images and files, and the "/" and "@" suggestion popup, shared by both composers.

import { INLINE_MAX, MAX_FILE, MAX_FILES, MAX_TOTAL, takesFile, toAttachment } from '../../core/attachments.js';
import { fmtBytes, fmtLimit } from '../../core/format.js';
import { fileToImage, isImageFile, MAX_IMAGES } from '../../core/images.js';
import { h, icon, t } from '../../core/ui.js';

/** `prompt`: a saved prompt, `shadows`: it takes the place of a command of that name. @typedef {{ name: string, description: string, prompt?: boolean, shadows?: boolean }} SlashCommand */
/**
 * @typedef {object} InputExtrasOptions
 * @property {HTMLTextAreaElement} ta
 * @property {HTMLElement} box element that accepts drops
 * @property {HTMLElement} thumbs container for the image previews and the files
 * @property {HTMLElement} suggest container for the suggestions
 * @property {() => SlashCommand[]} [getCommands]
 * @property {(q: string) => Promise<string[]>} [searchFiles]
 * @property {() => void} [onChange] runs after text or images changed
 * @property {() => boolean} [takesImages] false while the account refuses images: the field warns and they are left out
 * @property {() => SessionKind} [kind] a chat takes small text files only: the field warns and leaves out the others
 */
/** @typedef {{ images: PastedImage[], files: Attachment[] }} Attached */
/**
 * @typedef {object} InputExtras
 * @property {() => void} pickFiles opens the file dialog
 * @property {() => boolean} hasAttachments whether a message sent now would carry images or files
 * @property {() => void} commandsCame the commands arrived, maybe after somebody typed a slash
 * @property {() => void} repaint call when the answer of `takesImages` or `kind` may have changed
 * @property {() => Attached} take empties the field and returns its images and files
 * @property {(list: Attached) => void} restore puts them back after a failed send, in front of the ones added meanwhile
 * @property {(list: PastedImage[]) => void} release frees the preview URLs of sent images
 * @property {(list: PastedImage[]) => ImagePayload[]} payload what the daemon gets: nothing while the account refuses images
 * @property {(list: Attachment[]) => Attachment[]} usable the files the session can take
 */
/**
 * `replace` is how many typed characters before the caret a file row replaces.
 * @typedef {{ label: string, hint: string, value: string, replace?: number, badge?: string }} Suggestion
 */

let suggestSeq = 0;

/**
 * @param {InputExtrasOptions} options
 * @returns {InputExtras}
 */
export function attachInputExtras({
  ta,
  box,
  thumbs,
  suggest,
  getCommands = () => [],
  searchFiles = async () => [],
  onChange = () => {},
  takesImages = () => true,
  kind = () => 'code',
}) {
  /** @type {PastedImage[]} */
  let images = [];
  /** @type {Attachment[]} */
  let files = [];
  /** Why files of the last paste, drop or pick were left out; empty when all were added. */
  let skipped = '';
  const removed = () => {
    skipped = '';
    renderThumbs();
    onChange();
    ta.focus();
  };
  const renderThumbs = () => {
    thumbs.hidden = !images.length && !files.length && !skipped;
    const refused = files.filter((a) => !takesFile(a, kind()));
    thumbs.replaceChildren(
      ...images.map((im) =>
        h(
          'div',
          { 'data-part': 'composer-image' },
          h('img', { src: im.url, alt: t('session.image') }),
          h(
            'button',
            {
              type: 'button',
              'aria-label': t('common.delete'),
              onclick: () => {
                images = images.filter((x) => x !== im);
                URL.revokeObjectURL(im.url);
                removed();
              },
            },
            '×',
          ),
        ),
      ),
      ...files.map((a) =>
        h(
          'div',
          { 'data-part': 'composer-attachment', 'data-refused': refused.includes(a) ? 'true' : null, title: a.name },
          icon('file'),
          h('span', { 'data-part': 'composer-attachment-name' }, a.name),
          h('span', { 'data-part': 'composer-attachment-size' }, fmtBytes(a.size)),
          h(
            'button',
            {
              type: 'button',
              'aria-label': `${t('common.delete')}: ${a.name}`,
              onclick: () => {
                files = files.filter((x) => x !== a);
                removed();
              },
            },
            '×',
          ),
        ),
      ),
      ...(images.length && !takesImages()
        ? [h('p', { 'data-part': 'composer-images-warning', role: 'status' }, t('session.composer.imagesIgnored'))]
        : []),
      ...(refused.length
        ? [
            h(
              'p',
              { 'data-part': 'composer-images-warning', role: 'status' },
              t('session.composer.filesIgnored', { max: fmtLimit(INLINE_MAX), names: refused.map((a) => a.name).join(', ') }),
            ),
          ]
        : []),
      ...(skipped ? [h('p', { 'data-part': 'composer-images-warning', role: 'alert' }, skipped)] : []),
    );
  };
  /** @param {File[]} list */
  async function addFiles(list) {
    /** @type {string[]} */
    const failed = [];
    /** @type {string[]} */
    const large = [];
    /** @type {string[]} */
    const over = [];
    let tooMany = false,
      tooManyFiles = false;
    for (const f of list) {
      if (isImageFile(f)) {
        if (images.length >= MAX_IMAGES) {
          tooMany = true;
          continue;
        }
        try {
          images.push(await fileToImage(f));
        } catch {
          failed.push(f.name);
        }
        continue;
      }
      if (f.size > MAX_FILE) large.push(f.name);
      else if (files.length >= MAX_FILES) tooManyFiles = true;
      else if (files.reduce((n, a) => n + a.size, f.size) > MAX_TOTAL) over.push(f.name);
      else
        try {
          files.push(await toAttachment(f));
        } catch {
          failed.push(f.name);
        }
    }
    skipped = [
      failed.length ? t('session.composer.imagesSkipped', { names: failed.join(', ') }) : '',
      tooMany ? t('session.composer.imagesMax', { max: MAX_IMAGES }) : '',
      large.length ? t('session.composer.filesTooLarge', { max: fmtLimit(MAX_FILE), names: large.join(', ') }) : '',
      tooManyFiles ? t('session.composer.filesMax', { max: MAX_FILES }) : '',
      over.length ? t('session.composer.filesTotal', { max: fmtLimit(MAX_TOTAL), names: over.join(', ') }) : '',
    ]
      .filter(Boolean)
      .join(' ');
    renderThumbs();
    onChange();
    ta.focus();
  }
  ta.addEventListener('paste', (e) => {
    const list = [...(e.clipboardData?.files ?? [])];
    if (!list.length) return;
    e.preventDefault();
    addFiles(list);
  });
  box.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.types ?? [])].includes('Files')) {
      e.preventDefault();
      box.dataset.drop = 'true';
    }
  });
  box.addEventListener('dragleave', () => {
    delete box.dataset.drop;
  });
  box.addEventListener('drop', (e) => {
    delete box.dataset.drop;
    const list = [...(e.dataTransfer?.files ?? [])];
    if (!list.length) return;
    e.preventDefault();
    addFiles(list);
  });

  // "/" commands at the start of the text, "@" files anywhere
  /** @type {Suggestion[]} */
  let items = [];
  /** @type {'cmd' | 'file' | null} */
  let mode = null;
  let active = 0,
    seq = 0;
  // the focus stays in the field, so the field has to name the list and the row the arrows are on
  suggest.id ||= `ez-suggest-${++suggestSeq}`;
  ta.setAttribute('aria-controls', suggest.id);
  ta.setAttribute('aria-haspopup', 'listbox');
  ta.setAttribute('aria-autocomplete', 'list');
  const closeSuggest = () => {
    items = [];
    mode = null;
    suggest.hidden = true;
    suggest.replaceChildren();
    ta.removeAttribute('aria-activedescendant');
  };
  const paintSuggest = () => {
    suggest.hidden = !items.length;
    if (items.length) ta.setAttribute('aria-activedescendant', `${suggest.id}-${active}`);
    else ta.removeAttribute('aria-activedescendant');
    suggest.replaceChildren(
      ...items.map((it, i) =>
        h(
          'div',
          {
            id: `${suggest.id}-${i}`,
            role: 'option',
            'data-part': 'suggest-item',
            'aria-selected': String(i === active),
            onmousedown: (e) => {
              e.preventDefault();
              pick(i);
            },
          },
          h('span', { 'data-part': 'suggest-name', class: 'ez-mono' }, it.label),
          it.badge ? h('span', { class: 'ez-badge', 'data-part': 'suggest-prompt' }, it.badge) : null,
          it.hint ? h('span', { 'data-part': 'suggest-hint', class: 'ez-faint' }, it.hint) : null,
        ),
      ),
    );
    suggest.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  };
  async function refreshSuggest() {
    const before = ta.value.slice(0, ta.selectionStart);
    const cmd = /^\/(\S*)$/.exec(before);
    const file = !cmd && /(?:^|\s)@(\S*)$/.exec(before);
    const my = ++seq;
    if (cmd) {
      const q = (cmd[1] ?? '').toLowerCase();
      const list = getCommands().filter((c) => c.name.toLowerCase().startsWith(q) || (q.length > 1 && c.name.toLowerCase().includes(q)));
      mode = 'cmd';
      items = list.slice(0, 40).map((c) => ({
        label: `/${c.name}`,
        hint: c.description,
        value: `/${c.name} `,
        ...(c.prompt ? { badge: t(c.shadows ? 'prompts.badgeShadows' : 'prompts.badge') } : {}),
      }));
      active = 0;
    } else if (file) {
      const typed = file[1] ?? '';
      const list = await searchFiles(typed).catch(() => []);
      if (my !== seq) return;
      mode = 'file';
      items = list.map((f) => ({ label: f, hint: '', value: `@${f} `, replace: typed.length + 1 }));
      active = 0;
    } else {
      closeSuggest();
      return;
    }
    paintSuggest();
  }
  /** @param {number} i */
  function pick(i) {
    const it = items[i];
    if (!it) return;
    const pos = ta.selectionStart;
    const start = pos - (it.replace ?? 0);
    if (mode === 'cmd') ta.value = it.value + ta.value.slice(pos);
    else ta.value = ta.value.slice(0, start) + it.value + ta.value.slice(pos);
    const caret = mode === 'cmd' ? it.value.length : start + it.value.length;
    ta.setSelectionRange(caret, caret);
    closeSuggest();
    onChange();
    ta.focus();
  }
  ta.addEventListener('input', () => refreshSuggest());
  // late enough for a click on a suggestion to land; a field that has the focus back keeps its list
  ta.addEventListener('blur', () => setTimeout(() => document.activeElement !== ta && closeSuggest(), 120));
  // runs before the caller's Enter handler; when it consumes the key the caller's handler must not also send
  ta.addEventListener('keydown', (e) => {
    if (!items.length || e.isComposing) return;
    const eat = () => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      eat();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      paintSuggest();
      return;
    }
    const exact = mode === 'cmd' && ta.value.trim() === items[active]?.label; // "/clear" typed in full: Enter sends it
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !exact)) {
      eat();
      pick(active);
      return;
    }
    if (e.key === 'Escape') {
      eat();
      closeSuggest();
    }
  });

  const fileInput = h('input', {
    type: 'file',
    multiple: true,
    hidden: true,
    tabindex: '-1',
    'aria-hidden': 'true',
    'data-part': 'composer-file',
    onchange: (e) => {
      const list = [...(e.currentTarget.files ?? [])];
      e.currentTarget.value = '';
      if (list.length) addFiles(list);
    },
  });
  box.append(fileInput);

  return {
    pickFiles: () => fileInput.click(),
    hasAttachments: () => (images.length > 0 && takesImages()) || files.some((a) => takesFile(a, kind())),
    repaint: renderThumbs,
    commandsCame: () => {
      if (document.activeElement === ta && ta.value.startsWith('/')) refreshSuggest();
    },
    take: () => {
      const x = { images, files };
      images = [];
      files = [];
      skipped = '';
      renderThumbs();
      return x;
    },
    restore: (list) => {
      images = [...list.images, ...images].slice(0, MAX_IMAGES);
      files = [...list.files, ...files].slice(0, MAX_FILES);
      renderThumbs();
    },
    release: (list) => {
      for (const im of list) URL.revokeObjectURL(im.url);
    },
    // the daemon answers bad_request to images for an account that cannot take them
    payload: (list) => (takesImages() ? list.map(({ mediaType, data }) => ({ mediaType, data })) : []),
    usable: (list) => list.filter((a) => takesFile(a, kind())),
  };
}
