import { h } from './ui.js';

/**
 * A row of pills of which one is chosen.
 * @template {string} T
 * @param {{ part: string, label: string, options: { value: T, label: string }[], value: T, onPick: (value: T) => void }} o
 */
export function pillGroup({ part, label, options, value, onPick }) {
  const buttons = options.map((o) =>
    h(
      'button',
      {
        class: 'ez-pill',
        type: 'button',
        'data-value': o.value,
        onclick: () => {
          set(o.value);
          onPick(o.value);
        },
      },
      o.label,
    ),
  );
  /** @param {T} v */
  const set = (v) => {
    for (const b of buttons) {
      const on = String(b.dataset.value === v);
      b.dataset.active = on;
      b.setAttribute('aria-pressed', on);
    }
  };
  set(value);
  return h('div', { class: 'ez-pills', 'data-part': part, role: 'group', 'aria-label': label }, buttons);
}
