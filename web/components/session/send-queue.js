// Messages typed while a turn runs wait here and go out when the turn ends.
import { h, t } from '../../core/ui.js';

/** @typedef {{ text: string, images: ImagePayload[], files: Attachment[] }} QueuedMessage */

/** @param {{ onEmptied?: () => void }} [options] `onEmptied` takes the focus when the last message was deleted with it */
export function createSendQueue({ onEmptied } = {}) {
  const el = h('div', { 'data-part': 'queue-bar', hidden: true });
  /** @type {QueuedMessage[]} */
  const items = [];

  /** @param {QueuedMessage} item */
  function remove(item) {
    const at = items.indexOf(item);
    items.splice(at, 1);
    render();
    const next = /** @type {HTMLElement | undefined} */ (el.querySelectorAll('[data-part="queue-delete"]')[Math.min(at, items.length - 1)]);
    if (next) next.focus();
    else onEmptied?.();
  }

  function render() {
    el.hidden = !items.length;
    el.replaceChildren(
      ...items.map((item) => {
        const text = item.text || (item.images.length ? t('session.image') : item.files.map((a) => a.name).join(', '));
        return h(
          'div',
          { 'data-part': 'queue-item' },
          h('span', { class: 'ez-faint' }, t('session.queued')),
          h('span', { 'data-part': 'queue-text' }, text),
          h(
            'button',
            {
              type: 'button',
              class: 'ez-btn',
              'data-variant': 'ghost',
              'data-size': 'icon',
              'data-part': 'queue-delete',
              'aria-label': `${t('common.delete')}: ${text}`,
              onclick: () => remove(item),
            },
            '×',
          ),
        );
      }),
    );
  }

  return {
    el,
    size: () => items.length,
    /**
     * @param {string} text
     * @param {ImagePayload[]} images
     * @param {Attachment[]} files
     */
    push(text, images, files) {
      items.push({ text, images, files });
      render();
    },
    /** @param {QueuedMessage} item */
    unshift(item) {
      items.unshift(item);
      render();
    },
    shift() {
      const next = items.shift();
      render();
      return next;
    },
    /** Empties the queue and returns the waiting texts as one. */
    drainText() {
      const text = items
        .splice(0)
        .map((item) => item.text)
        .filter(Boolean)
        .join('\n');
      render();
      return text;
    },
  };
}
