// A message taken back outside its session view (from a toast) waits here for that view's composer.

/** @type {Map<string, { text: string, images: ImagePayload[] }>} */
const waiting = new Map();

/**
 * @param {string} sid
 * @param {{ text: string, images: ImagePayload[] }} message
 */
export function handUndone(sid, message) {
  waiting.set(sid, message);
  window.dispatchEvent(new CustomEvent('ez:undone', { detail: { sid } }));
}

/**
 * @param {string} sid
 * @returns {{ text: string, images: ImagePayload[] } | null}
 */
export function takeUndone(sid) {
  const message = waiting.get(sid) ?? null;
  waiting.delete(sid);
  return message;
}
