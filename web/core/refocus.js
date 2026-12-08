// Lists are redrawn whole; the control that had the focus is found again in the new rows.

/**
 * The same control in the same row: the `data-part` inside the element that carries `owner` with value `id`.
 * @param {HTMLElement} root
 * @param {string} owner attribute that names a row, such as `data-profile`
 * @param {string | null | undefined} id
 * @param {string | null | undefined} part
 * @returns {HTMLElement | null}
 */
export function controlIn(root, owner, id, part) {
  if (!part) return null;
  const scope = id == null ? root : root.querySelector(`[${owner}="${CSS.escape(id)}"]`);
  const selector = `[data-part="${CSS.escape(part)}"]`;
  // the row itself may be the control, as a link is
  return /** @type {HTMLElement | null} */ ((scope?.matches(selector) ? scope : scope?.querySelector(selector)) ?? null);
}

/**
 * Runs `draw` and puts the focus back where it was inside `root`.
 * @param {HTMLElement} root
 * @param {string} owner attribute that names a row
 * @param {() => void} draw
 */
export function keepFocus(root, owner, draw) {
  const had = /** @type {HTMLElement | null} */ (root.contains(document.activeElement) ? document.activeElement : null);
  const part = had?.dataset.part;
  const id = had?.closest(`[${owner}]`)?.getAttribute(owner);
  draw();
  if (!had || document.activeElement === had) return;
  // a node that was moved keeps its place in the list but not the focus
  (root.contains(had) ? had : controlIn(root, owner, id, part))?.focus();
}
