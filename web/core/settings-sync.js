// Reloads the language and the theme only when the daemon reports a change to them.

/**
 * Returns the handler for `settings.updated`. Changes run in sequence so two close together end on the last one.
 * The shell is redrawn only for another language, since a redraw replaces the view and what the user was typing.
 * @param {object} o
 * @param {Settings} o.shown the settings the page was drawn with
 * @param {() => Settings} o.current
 * @param {(next: Settings) => void} o.set
 * @param {() => Promise<void>} o.reloadLanguage
 * @param {() => Promise<void>} o.reloadTheme
 * @param {() => void} o.redraw
 * @returns {(next: Settings) => Promise<void>}
 */
export function createSettingsSync({ shown, current, set, reloadLanguage, reloadTheme, redraw }) {
  let { language, theme } = shown;
  /** @type {Promise<void>} */
  let busy = Promise.resolve();
  async function sync() {
    const now = current();
    const newLanguage = now.language !== language;
    const newTheme = now.theme !== theme;
    if (!newLanguage && !newTheme) return;
    await Promise.all([newLanguage ? reloadLanguage() : null, newTheme ? reloadTheme() : null]);
    ({ language, theme } = now);
    if (newLanguage) redraw();
  }
  return (next) => {
    set(next);
    // a failed load leaves the page as it was; the next change tries again
    busy = busy.then(sync).catch((e) => console.error(e));
    return busy;
  };
}
