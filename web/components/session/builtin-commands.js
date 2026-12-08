import { navigate } from '../../core/ui.js';
import { commandName } from './commands.js';
import { contextTitle, usageText } from './header.js';

/**
 * @typedef {object} BuiltinCommandsOptions
 * @property {import('./session-data.js').SessionData} data
 * @property {HTMLElement} composerEl
 * @property {ReturnType<typeof import('./run-settings.js').createRunSettings>} settings
 * @property {ReturnType<typeof import('./actions.js').createSessionActions>} actions
 * @property {import('./claude-tools.js').Notice} notice
 */

/**
 * The returned runner answers true when it handled the command; anything else goes to Claude as a prompt.
 * @param {BuiltinCommandsOptions} options
 * @returns {(text: string) => boolean}
 */
export function createBuiltinCommands({ data, composerEl, settings, actions, notice }) {
  /** @param {string} part */
  const pill = (part) => /** @type {HTMLElement | null} */ (composerEl.querySelector(`[data-part="${part}"]`)) ?? composerEl;
  /** @type {Record<string, () => void>} */
  const builtins = {
    clear: () => navigate('/new'),
    model: () => settings.modelMenu(pill('model-pill')),
    mode: () => {
      if (data.session?.kind !== 'chat') settings.modeMenu(pill('mode-pill'));
    },
    effort: () => settings.effortMenu(pill('effort-pill')),
    rename: actions.rename,
    archive: actions.toggleArchive,
    export: actions.exportMarkdown,
    mcp: actions.openMcp,
    cost: () =>
      notice(
        [usageText(data.usage), data.session?.context ? contextTitle(data.session.context) : null].filter(Boolean).join(' · '),
        'info',
      ),
    help: () =>
      notice(
        data
          .commands()
          .map((c) => `/${c.name}: ${c.description}`)
          .join('\n'),
        'info',
      ),
  };
  return (text) => {
    const name = commandName(text);
    const run = Object.hasOwn(builtins, name) ? builtins[name] : undefined;
    if (!run || (name === 'mcp' && !data.isClaude())) return false;
    run();
    return true;
  };
}
