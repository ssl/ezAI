// The last row of the message list while a turn runs: what Claude is doing and for how long.

import { elapsed } from '../../core/format.js';
import { h, t } from '../../core/ui.js';

/**
 * @param {HTMLElement} messages
 * @param {() => void} onShown runs when the row was added to the list
 */
export function createWorkingRow(messages, onShown) {
  const label = h('span', { 'data-part': 'working-label' });
  // ticks every second, which a live region would read out every second
  const time = h('span', { 'data-part': 'working-time', class: 'ez-faint ez-mono', 'aria-hidden': 'true' });
  const el = h(
    'div',
    { 'data-part': 'working', role: 'status', 'aria-live': 'polite' },
    h('span', { 'data-part': 'working-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
    label,
    time,
  );
  let on = false;
  let since = 0;
  let timer = 0;
  /** @type {string | null} */
  let tool = null;
  let compacting = false;

  function paint() {
    if (!on) {
      el.remove();
      clearInterval(timer);
      timer = 0;
      since = 0;
      tool = null;
      compacting = false;
      return;
    }
    if (!since) since = Date.now();
    label.textContent = compacting
      ? t('session.working.compacting')
      : tool
        ? t('session.working.tool', { tool })
        : t('session.working.thinking');
    const tick = () => {
      const seconds = Math.floor((Date.now() - since) / 1000);
      time.textContent = seconds >= 1 ? elapsed(seconds) : '';
    };
    tick();
    if (!timer) timer = setInterval(tick, 1000);
    if (el.parentNode !== messages || messages.lastChild !== el) {
      messages.append(el);
      onShown();
    }
  }

  return {
    /** @param {boolean} running */
    render(running) {
      on = running;
      paint();
    },
    /** @param {string | null} name null when it is thinking or writing */
    setTool(name) {
      tool = name;
      compacting = false;
      paint();
    },
    /** @param {boolean} now the conversation is being compacted, until its note or the next output comes */
    setCompacting(now) {
      if (compacting === now) return;
      compacting = now;
      paint();
    },
    tool: () => tool,
    /**
     * Goes above the working row when that is showing.
     * @template {Node} N
     * @param {N} node
     * @returns {N}
     */
    place(node) {
      if (el.parentNode === messages) messages.insertBefore(node, el);
      else messages.append(node);
      return node;
    },
    dispose() {
      clearInterval(timer);
    },
  };
}
