import { h, icon, t } from './ui.js';

const SHOWN_MS = 1500;

/**
 * False when the browser refuses.
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/**
 * Shows for a moment whether the copy worked: in its label, or with `iconOnly` in its title and `data-done`.
 * @param {object} o
 * @param {string | (() => string)} o.text
 * @param {string} [o.label]
 * @param {string} [o.copied]
 * @param {boolean} [o.iconOnly]
 * @param {() => void} [o.onFail] called instead of showing the failure in the button
 * @param {string} [o.part]
 * @param {string} [o.variant]
 * @param {string} [o.size]
 */
export function copyButton({
  text,
  label = t('session.copy'),
  copied = t('session.copied'),
  iconOnly = false,
  onFail,
  part,
  variant,
  size,
}) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let back;
  /** @param {string} now */
  const show = (now) => {
    if (iconOnly) button.title = now;
    else button.textContent = now;
  };
  const button = h(
    'button',
    {
      type: 'button',
      class: 'ez-btn',
      'data-part': part,
      'data-variant': variant,
      'data-size': iconOnly ? 'icon' : size,
      ...(iconOnly ? { title: label, 'aria-label': label } : {}),
      onclick: async () => {
        const ok = await copyText(typeof text === 'function' ? text() : text);
        clearTimeout(back);
        if (!ok && onFail) return onFail();
        show(ok ? copied : t('session.copyFailed'));
        if (iconOnly) button.dataset.done = String(ok);
        back = setTimeout(() => {
          delete button.dataset.done;
          show(label);
        }, SHOWN_MS);
      },
    },
    iconOnly ? icon('copy') : label,
  );
  return button;
}
