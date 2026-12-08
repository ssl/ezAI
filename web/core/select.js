// A button that opens the shared choice menu and behaves like <select>: `.value`, a bubbling 'change' event, `setOptions`.

import { openChoiceMenu } from './choice-menu.js';
import { h, icon } from './ui.js';

/**
 * @param {SelectFieldOptions} [options]
 * @returns {SelectFieldElement}
 */
export function selectField({ options = [], value = '', variant = 'field', icon: lead = null, onchange = null, ...attrs } = {}) {
  let list = options;
  let current = value;
  const text = h('span', { 'data-part': 'select-text' });
  const dot = h('span', { class: 'ez-dot', hidden: true });
  /** @type {SelectFieldElement} */
  const btn = /** @type {SelectFieldElement} */ (
    h(
      'button',
      {
        type: 'button',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
        ...attrs,
        class: variant === 'chip' ? 'ez-pill' : 'ez-select',
        'data-select': variant,
        onclick: () =>
          openChoiceMenu(btn, {
            label: String(attrs['aria-label'] ?? ''),
            rows: list.map((o) => ({ ...o, checked: o.value === current, onSelect: () => pick(o.value, true) })),
          }),
      },
      lead ? icon(lead) : null,
      dot,
      text,
      icon('chevronDown'),
    )
  );

  function paint() {
    const o = list.find((x) => x.value === current) ?? null;
    text.textContent = o ? (o.short ?? o.label) : '';
    dot.hidden = !o?.dot;
    if (o?.dot) dot.style.background = o.dot;
    btn.dataset.value = current;
  }
  /**
   * @param {string} v
   * @param {boolean} user 'change' fires only for a pick by the user
   */
  function pick(v, user) {
    if (v === current) return;
    current = v;
    paint();
    if (user) btn.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (onchange) btn.addEventListener('change', onchange);
  Object.defineProperty(btn, 'value', {
    get: () => current,
    set: (v) => {
      current = list.some((o) => o.value === String(v)) ? String(v) : (list[0]?.value ?? '');
      paint();
    },
  });
  btn.setOptions = (next) => {
    list = next;
    if (!list.some((o) => o.value === current)) current = list[0]?.value ?? '';
    paint();
  };
  btn.setOptions(list);
  if (value !== '') btn.value = value;
  return btn;
}
