// Pasted and dropped images. Large ones are scaled down to keep messages light.
import { h, icon, t } from './ui.js';

const TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_EDGE = 1568;
const MAX_RAW = 1_500_000;
export const MAX_IMAGES = 8;

/** @param {File | null | undefined} f */
export const isImageFile = (f) => TYPES.has(f?.type ?? '');

/**
 * @param {Blob} blob
 * @returns {Promise<string>}
 */
const toBase64 = (blob) =>
  new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] ?? '');
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });

/**
 * @param {File} file
 * @returns {Promise<PastedImage>}
 */
export async function fileToImage(file) {
  let bmp = null;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    /* some gif and webp files cannot be decoded: send them as they are */
  }
  try {
    const small = file.size <= MAX_RAW && (!bmp || Math.max(bmp.width, bmp.height) <= MAX_EDGE);
    if (small || !bmp || file.type === 'image/gif') {
      if (file.size > 5_000_000) throw new Error('image too large');
      return { mediaType: file.type, data: await toBase64(file), url: URL.createObjectURL(file) };
    }
    const k = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    const g = c.getContext('2d');
    if (!g) throw new Error('canvas unavailable');
    g.drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await /** @type {Promise<Blob | null>} */ (new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88)));
    if (!blob) throw new Error('image could not be encoded');
    return { mediaType: 'image/jpeg', data: await toBase64(blob), url: URL.createObjectURL(blob) };
  } finally {
    // the decoded pixels are held until closed, not until collected
    bmp?.close();
  }
}

/** @param {ImagePayload} i */
export const imageSrc = (i) => `data:${i.mediaType};base64,${i.data}`;

/** @type {((ref: string) => Promise<ImagePayload>) | null} */
let fetchImage = null;
/** How an image that history sent as a reference is fetched. @param {(ref: string) => Promise<ImagePayload>} f */
export const setImageFetcher = (f) => {
  fetchImage = f;
};
/** @type {WeakMap<Element, string>} */
const waiting = new WeakMap();
/** One observer per scroller, and one for the window. @type {WeakMap<Element, IntersectionObserver>} */
const observers = new WeakMap();
/** @type {IntersectionObserver | null} */
let windowObserver = null;

/** @param {Element} el */
function scrollerOf(el) {
  for (let p = el.parentElement; p; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  return null;
}

/**
 * Sets the picture; when it grows the row above what the reader looks at, the scroller moves with it, unless the browser
 * already keeps the place itself (overflow-anchor).
 * @param {HTMLImageElement} img
 * @param {string} src
 * @param {Element | null} root
 */
function show(img, src, root) {
  let row = /** @type {Element | null} */ (img);
  while (root && row && row.parentElement !== root) row = row.parentElement;
  if (root && row && getComputedStyle(root).overflowAnchor !== 'auto') {
    const box = row;
    const was = box.getBoundingClientRect().height;
    img.addEventListener(
      'load',
      () => {
        const r = box.getBoundingClientRect();
        const grew = r.height - was;
        if (grew && r.bottom - grew <= root.getBoundingClientRect().top) root.scrollTop += grew;
      },
      { once: true },
    );
  }
  img.src = src;
}

/**
 * A picture that could not be fetched becomes a Retry button in its place.
 * @param {HTMLImageElement} img
 * @param {string} ref
 * @param {Element | null} root
 */
function fetchInto(img, ref, root) {
  fetchImage?.(ref).then(
    (im) => show(img, imageSrc(im), root),
    () => {
      const again = h(
        'button',
        {
          type: 'button',
          class: 'ez-btn',
          'data-part': 'message-image-retry',
          onclick: () => {
            const focused = document.activeElement === again;
            again.replaceWith(img);
            if (focused) img.focus();
            fetchInto(img, ref, root);
          },
        },
        icon('reload'),
        t('common.retry'),
      );
      img.replaceWith(again);
    },
  );
}

/**
 * Fetches the image of a reference once it comes within 800 pixels of what its scroller shows, so a long history does
 * not load every screenshot but the reader rarely sees one arrive.
 * @param {HTMLImageElement} img
 * @param {string} ref
 */
export function loadWhenNear(img, ref) {
  if (typeof IntersectionObserver === 'undefined') return void fetchInto(img, ref, null);
  waiting.set(img, ref);
  // the row is put on the page after it is built, and only then is its scroller known
  queueMicrotask(() => {
    const root = img.isConnected ? scrollerOf(img) : null;
    let io = root ? observers.get(root) : windowObserver;
    if (!io) {
      io = new IntersectionObserver(
        (entries, self) => {
          for (const e of entries) {
            const ref = waiting.get(e.target);
            if (!e.isIntersecting || ref === undefined) continue;
            self.unobserve(e.target);
            waiting.delete(e.target);
            fetchInto(/** @type {HTMLImageElement} */ (e.target), ref, root);
          }
        },
        { root, rootMargin: '800px' },
      );
      if (root) observers.set(root, io);
      else windowObserver = io;
    }
    io.observe(img);
  });
}

/**
 * Shows an image at full size in a modal dialog; Escape, the button and a click outside `bar` close it.
 * @param {string} src
 * @param {{ bar?: HTMLElement | null, label?: string }} [o] `bar` stands under the image
 * @returns {() => void} closes it
 */
export function openLightbox(src, { bar = null, label = t('session.image') } = {}) {
  const opener = /** @type {HTMLElement | null} */ (document.activeElement);
  const shut = h(
    'button',
    {
      type: 'button',
      class: 'ez-btn',
      'data-variant': 'ghost',
      'data-size': 'icon',
      'data-part': 'lightbox-close',
      'aria-label': t('common.close'),
      title: t('common.close'),
    },
    icon('x'),
  );
  const box = h(
    'div',
    { 'data-part': 'lightbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': label },
    h('img', { src, alt: label }),
    bar,
    shut,
  );
  const close = () => {
    box.remove();
    document.removeEventListener('keydown', onKey, true);
    if (opener?.isConnected) opener.focus?.();
  };
  /** @param {KeyboardEvent} e */
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const stops = [...box.querySelectorAll('button')];
      const at = stops.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
      stops.at((at + (e.shiftKey ? -1 : 1)) % stops.length)?.focus();
    }
  };
  box.addEventListener('click', (e) => {
    if (!bar?.contains(/** @type {Node} */ (e.target))) close();
  });
  document.addEventListener('keydown', onKey, true);
  document.body.append(box);
  shut.focus();
  return close;
}
