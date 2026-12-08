import { t } from '../../core/ui.js';

/** Handled in the app. */
export const BUILTINS = ['clear', 'model', 'mode', 'effort', 'rename', 'archive', 'export', 'cost', 'mcp', 'help'];
/** Claude Code's own commands that work as a normal prompt. */
const PASS_THROUGH = ['compact', 'context', 'init', 'goal'];

/** @param {string} name */
const described = (name) => ({ name, description: t(`session.cmd.${name}`) });

/**
 * `custom` are the commands and skills of the project.
 * @param {{ claude: boolean, custom?: CommandInfo[] }} options
 * @returns {{ name: string, description: string }[]}
 */
export function commandList({ claude, custom = [] }) {
  const own = BUILTINS.filter((name) => name !== 'mcp' || claude).map(described);
  if (!claude) return own;
  const names = new Set(own.map((c) => c.name));
  const extra = [
    ...PASS_THROUGH.map(described),
    ...custom.map((c) => ({ name: c.name, description: c.description || t(`session.cmd.${c.kind}`) })),
  ].filter((c) => {
    if (names.has(c.name)) return false;
    names.add(c.name);
    return true;
  });
  return [...own, ...extra].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The command a typed line starts with ("/model opus" gives "model").
 * @param {string} text
 * @returns {string}
 */
export const commandName = (text) => text.slice(1).split(/\s+/)[0] ?? '';
