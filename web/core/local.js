// Small per-device values in localStorage, which may be unavailable.

/**
 * null removes the key.
 * @param {string} key
 * @param {string | null} value
 */
export const remember = (key, value) => {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
};
/**
 * null when there is nothing, or when localStorage is unavailable.
 * @param {string} key
 * @returns {string | null}
 */
export const recall = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
