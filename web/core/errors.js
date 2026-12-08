/**
 * The message of a rejected request, or of whatever else was thrown.
 * @param {unknown} e
 * @param {string} [fallback]
 */
export const errText = (e, fallback) => /** @type {RequestError | null | undefined} */ (e)?.message ?? fallback ?? String(e);
