/**
 * While open, a press outside or a window resize closes the popover, and keys go to it before the page.
 * @param {object} o
 * @param {() => Array<Element | null | undefined>} o.within the popover and what else counts as inside it
 * @param {(e: KeyboardEvent) => void} o.onKey
 * @param {() => void} o.close
 * @returns {() => void} stops watching
 */
export function watchPopover({ within, onKey, close }) {
  /** @param {PointerEvent} e */
  const onDown = (e) => {
    const target = e.target;
    if (!(target instanceof Node) || !within().some((el) => el?.contains(target))) close();
  };
  const onResize = () => close();
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  return () => {
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
  };
}

/**
 * The keys every popover list answers to: arrows, Home and End move, Escape closes and returns to the anchor, Tab closes and moves on.
 * @param {object} o
 * @param {() => HTMLElement[]} o.items the rows that can take the focus, in order
 * @param {() => void} o.close
 * @param {HTMLElement} o.anchor
 * @returns {(e: KeyboardEvent) => void}
 */
export function listKeys({ items, close, anchor }) {
  return (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      anchor.focus?.();
      return;
    }
    if (e.key === 'Tab') {
      // the menu is at the end of the page; Tab has to continue from the button that opened it
      close();
      anchor.focus?.();
      return;
    }
    const list = items();
    if (!list.length) return;
    const i = list.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    const to =
      e.key === 'ArrowDown'
        ? (i + 1) % list.length
        : e.key === 'ArrowUp'
          ? (i - 1 + list.length) % list.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? list.length - 1
              : -1;
    if (to >= 0) {
      e.preventDefault();
      list[to]?.focus();
    }
  };
}
