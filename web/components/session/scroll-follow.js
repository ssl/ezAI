// Keeps the message list at the bottom while it grows, until the reader scrolls up; then a jump button appears.
import { h, icon, t } from '../../core/ui.js';

/** @param {HTMLElement} messages */
export function createScrollFollow(messages) {
  let stick = true;
  let following = false;
  let lastSet = 0;
  let disposed = false;

  const jump = h(
    'button',
    {
      type: 'button',
      class: 'ez-btn',
      'data-part': 'jump-latest',
      hidden: true,
      'aria-label': t('session.jump'),
      onclick: () => toBottom(true),
    },
    icon('chevronDown'),
    t('session.jump'),
  );

  const nearBottom = () => messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;

  // eases towards the bottom every frame instead of jumping after each change
  function follow() {
    if (following) return;
    following = true;
    const tick = () => {
      if (disposed || !stick) {
        following = false;
        return;
      }
      const target = messages.scrollHeight - messages.clientHeight;
      const distance = target - messages.scrollTop;
      if (distance < 1) {
        following = false;
        jump.hidden = true;
        return;
      }
      lastSet = Math.min(target, messages.scrollTop + Math.max(1, distance * 0.22));
      messages.scrollTop = lastSet;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  /** Follows to the bottom when the reader is there; `force` goes there regardless. */
  function toBottom(force = false) {
    if (redrawing) return;
    if (force) stick = true;
    if (!stick) return;
    jump.hidden = true;
    follow();
  }

  /** While the whole list is redrawn its height says nothing about where the reader is. */
  let redrawing = false;
  /**
   * Runs `draw`, which replaces the whole list, and leaves the reader where they were; `first` goes to the bottom.
   * The bottom is set at once, before the next paint: easing there would scroll the whole history past.
   * @param {boolean} first
   * @param {() => void} draw
   */
  function redraw(first, draw) {
    const top = messages.scrollTop;
    const atBottom = first || stick;
    redrawing = true;
    try {
      draw();
    } finally {
      redrawing = false;
      stick = atBottom;
      if (atBottom) {
        messages.scrollTop = messages.scrollHeight;
        lastSet = messages.scrollTop;
        jump.hidden = true;
      } else {
        messages.scrollTop = top;
        jump.hidden = nearBottom();
      }
    }
  }

  /**
   * Runs `change`, which adds rows above the ones on screen, and puts the row the reader looks at back where it was.
   * @param {() => void} change
   * @param {Element | null} [above] a row that stays above the added ones, so it cannot be the one to hold still
   */
  function keep(change, above = null) {
    // at the bottom nothing has to be measured: it stays there
    const top = stick ? 0 : messages.getBoundingClientRect().top;
    const anchor = stick ? null : ([...messages.children].find((row) => row !== above && row.getBoundingClientRect().bottom > top) ?? null);
    const was = anchor?.getBoundingClientRect().top ?? 0;
    redrawing = true;
    try {
      change();
    } finally {
      redrawing = false;
    }
    // a reader at the bottom stays there, as with any other growth
    if (stick) {
      messages.scrollTop = messages.scrollHeight;
      lastSet = messages.scrollTop;
    } else if (anchor?.isConnected) messages.scrollTop += anchor.getBoundingClientRect().top - was;
  }

  messages.addEventListener('scroll', () => {
    if (redrawing) return;
    if (following && messages.scrollTop >= lastSet - 2) return; // the easing itself, not the user
    stick = nearBottom();
    jump.hidden = stick;
  });
  messages.addEventListener(
    'wheel',
    (e) => {
      if (e.deltaY < 0) {
        stick = false;
        jump.hidden = nearBottom();
      }
    },
    { passive: true },
  );
  // a picture that finishes loading grows the list without a mutation
  messages.addEventListener(
    'load',
    () => {
      if (stick && !redrawing) follow();
    },
    true,
  );
  // growth that bypasses append() (streamed text, expanding cards, the working row) keeps following too
  const growth = new MutationObserver(() => {
    if (stick && !redrawing) follow();
  });
  growth.observe(messages, { childList: true, subtree: true, characterData: true });

  return {
    jump,
    atBottom: () => stick,
    toBottom,
    redraw,
    keep,
    dispose() {
      disposed = true;
      growth.disconnect();
    },
  };
}
