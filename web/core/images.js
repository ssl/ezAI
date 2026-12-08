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

/**
 * Shows an image at full size in a modal dialog; Escape, the button and a click anywhere close it.
 * @param {string} src
 */
export function openLightbox(src) {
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
    { 'data-part': 'lightbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('session.image') },
    h('img', { src, alt: t('session.image') }),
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
      // the button is the only stop, so Tab stays on it
      e.preventDefault();
      shut.focus();
    }
  };
  box.addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);
  document.body.append(box);
  shut.focus();
}
