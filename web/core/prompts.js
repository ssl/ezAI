// Saved prompts in the composer: which apply to an account, how they join the "/" suggestions, and how /name becomes text.

/** @typedef {{ name: string, description: string, prompt?: boolean, shadows?: boolean }} SlashEntry */

/**
 * The prompts of an account; every prompt when the account is not known yet.
 * @param {SavedPrompt[] | null | undefined} prompts
 * @param {string | null | undefined} profileId
 * @returns {SavedPrompt[]}
 */
export function promptsFor(prompts, profileId) {
  return (prompts ?? []).filter((p) => !profileId || p.scope === 'all' || p.scope.includes(profileId));
}

/**
 * The text a typed line sends: a `/name` of a prompt becomes its text, with what follows the name in place of every
 * `$ARGUMENTS` (or after the text, when it has none). Null when the line calls no prompt.
 * @param {string} line
 * @param {SavedPrompt[]} prompts
 * @returns {string | null}
 */
export function expandPrompt(line, prompts) {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(line.trim());
  const p = m && prompts.find((x) => x.name === m[1]);
  if (!p) return null;
  const args = (m?.[2] ?? '').trim();
  if (p.text.includes('$ARGUMENTS')) return p.text.replaceAll('$ARGUMENTS', () => args);
  return args ? `${p.text.trimEnd()}\n\n${args}` : p.text;
}

/**
 * The "/" suggestions with the prompts in them: a prompt takes the place of a command of the same name, and says so.
 * @param {SlashEntry[]} commands
 * @param {SavedPrompt[]} prompts
 * @returns {SlashEntry[]}
 */
export function withPrompts(commands, prompts) {
  if (!prompts.length) return commands;
  const taken = new Set(commands.map((c) => c.name));
  const names = new Set(prompts.map((p) => p.name));
  return [
    ...prompts.map((p) => ({
      name: p.name,
      description: p.description || (p.text.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, 120),
      prompt: true,
      shadows: taken.has(p.name),
    })),
    ...commands.filter((c) => !names.has(c.name)),
  ].sort((a, b) => a.name.localeCompare(b.name));
}
