// Pasted and dropped images and the "/" and "@" suggestion popup, shared by both composers.

import { fileToImage, isImageFile, MAX_IMAGES } from '../../core/images.js';
import { h, t } from '../../core/ui.js';

/** `prompt`: a saved prompt, `shadows`: it takes the place of a command of that name. @typedef {{ name: string, description: string, prompt?: boolean, shadows?: boolean }} SlashCommand */
/**
 * @typedef {object} InputExtrasOptions
 * @property {HTMLTextAreaElement} ta
 * @property {HTMLElement} box element that accepts drops
 * @property {HTMLElement} thumbs container for the image previews
 * @property {HTMLElement} suggest container for the suggestions
 * @property {() => SlashCommand[]} [getCommands]
 * @property {(q: string) => Promise<string[]>} [searchFiles]
 * @property {() => void} [onChange] runs after text or images changed
 * @property {() => boolean} [takesImages] false while the account refuses images: the field warns and they are left out
 */
/**
 * @typedef {object} InputExtras
 * @property {() => void} pickFiles opens the file dialog
 * @property {() => boolean} hasImages whether a message sent now would carry images
 * @property {() => void} repaintImages call when the answer of `takesImages` may have changed
 * @property {() => PastedImage[]} takeImages empties the field and returns its images
 * @property {(list: PastedImage[]) => void} restoreImages puts them back after a failed send, in front of the ones added meanwhile
 * @property {(list: PastedImage[]) => void} release frees the preview URLs of sent images
 * @property {(list: PastedImage[]) => ImagePayload[]} payload what the daemon gets: nothing while the account refuses images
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
}) {
  /** @type {PastedImage[]} */
  let images = [];
  /** Why images of the last paste, drop or pick were left out; empty when all were added. */
  let skipped = '';
  const renderThumbs = () => {
    thumbs.hidden = !images.length && !skipped;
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
                skipped = '';
                images = images.filter((x) => x !== im);
                URL.revokeObjectURL(im.url);
                renderThumbs();
                onChange();
                ta.focus();
              },
            },
            '×',
          ),
        ),
      ),
      ...(images.length && !takesImages()
        ? [h('p', { 'data-part': 'composer-images-warning', role: 'status' }, t('session.composer.imagesIgnored'))]
        : []),
      ...(skipped ? [h('p', { 'data-part': 'composer-images-warning', role: 'alert' }, skipped)] : []),
    );
  };
  /** @param {File[]} files */
  async function addFiles(files) {
    /** @type {string[]} */
    const failed = [];
    let tooMany = false;
    for (const f of files.filter(isImageFile)) {
      if (images.length >= MAX_IMAGES) {
        tooMany = true;
        break;
      }
      try {
        images.push(await fileToImage(f));
      } catch {
        failed.push(f.name);
      }
    }
    skipped = [
      failed.length ? t('session.composer.imagesSkipped', { names: failed.join(', ') }) : '',
      tooMany ? t('session.composer.imagesMax', { max: MAX_IMAGES }) : '',
    ]
      .filter(Boolean)
      .join(' ');
    renderThumbs();
    onChange();
    ta.focus();
  }
  ta.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files ?? [])].filter(isImageFile);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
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
    const files = [...(e.dataTransfer?.files ?? [])].filter(isImageFile);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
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
    accept: 'image/*',
    multiple: true,
    hidden: true,
    tabindex: '-1',
    'aria-hidden': 'true',
    'data-part': 'composer-file',
    onchange: (e) => {
      const files = [...(e.currentTarget.files ?? [])];
      e.currentTarget.value = '';
      if (files.length) addFiles(files);
    },
  });
  box.append(fileInput);

  return {
    pickFiles: () => fileInput.click(),
    hasImages: () => images.length > 0 && takesImages(),
    repaintImages: renderThumbs,
    takeImages: () => {
      const x = images;
      images = [];
      skipped = '';
      renderThumbs();
      return x;
    },
    restoreImages: (list) => {
      images = [...list, ...images].slice(0, MAX_IMAGES);
      renderThumbs();
    },
    release: (list) => {
      for (const im of list) URL.revokeObjectURL(im.url);
    },
    // the daemon answers bad_request to images for an account that cannot take them
    payload: (list) => (takesImages() ? list.map(({ mediaType, data }) => ({ mediaType, data })) : []),
  };
}
