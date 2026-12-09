// What "allow for this session" remembers: a rule (tool + scope), never a bare shell or file tool.
import { resolve } from 'node:path';
import type { ApprovalRule } from '../../../../protocol/index.ts';
import { isRecord, str } from '../../lib/guards.ts';
import { browserOrigin, browserUrl, URL_BROWSER_TOOLS } from '../../sessions/browser-tools.ts';
import type { ApprovalRequest } from '../../sessions/runtime.ts';
import { editsInside, plainPathInside } from '../../sessions/tool-paths.ts';

/** Scope of a tool that is remembered by name (MCP tools, WebFetch, ...). */
export const WHOLE_TOOL = '';
/** Scope of a file tool: only paths inside the session's working folder, outside its dot-files and dot-folders. */
export const IN_CWD = 'cwd';
// shell scopes: `=<command>` is that exact command, `@["<cwd>","<command>"]` that exact command in that folder, `^<program>` is a read-only program
// whose file arguments all lie inside the session's working folder, outside its dot-paths
const EXACT = '=';
const EXACT_IN = '@';
const PREFIX = '^';
// the scope of a browser tool that loads a URL is an origin such as `https://example.com`

const SHELL_TOOLS = new Set(['Bash']);
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** Tools of ACP agents that a rule cannot be held to: file tools whose input shape is not known, and a call of a kind ezAI does not know. Always asked. */
const NEVER_REMEMBERED = new Set(['Delete', 'Move', 'Tool']);

/**
 * Programs that only read. The pattern names the options that write a file, run a program, or reach files the arguments do not
 * name (recursion into dot-paths, following symlinks, hidden files, a list of files in a file); GNU long options may be
 * abbreviated. grep recursion is refused whole: it walks into `.env` and `.git`, and BSD grep's -S/-O follow symlinks out of the
 * folder. ls recursion, symlink following and dot names ask: `ls -RL` lists folders a symlink points to outside the working
 * folder, `-a` the dot-paths. Not git: repo config (fsmonitor, diff drivers, pagers) decides what even `git status` runs.
 */
const READ_ONLY = new Map<string, RegExp | null>([
  ['ls', /^--(a|rec|de)|^-[^-]*[aAfRLH]/],
  ['cat', null],
  ['pwd', null],
  ['grep', /^--(d|rec|inc|exc)|^-[^-]*[rRdSOp]/],
  ['head', null],
  ['tail', null],
  ['wc', /^--files0/],
  ['which', null],
  ['echo', null],
  ['rg', /^--(pre|hostname-bin|follow|hidden|unrestricted|no-ignore)|^-[^-]*[Lu.]/],
]);
/** Short options that take a value: glued to the option (`-fname`) it is a file the words do not show, unless it is a number. */
const VALUE_OPTIONS = new Map<string, string>([
  ['grep', 'ABCDdefm'],
  ['head', 'nc'],
  ['tail', 'nbc'],
  ['ls', 'ITw'],
  ['rg', 'ABCEMTdefgjmrt'],
]);
/** Read-only programs whose arguments are not files, so their rule holds in any folder. */
const NO_FILES = new Set(['pwd', 'which', 'echo']);
/** An option as a rule can hold it: a name, maybe with `=value`; anything else may glue a file name to a short option. */
const PLAIN_OPTION = /^--?[\w-]*(=.*)?$/;

/**
 * Operators, substitutions, expansions and redirections: such a command is more than its first words say.
 * Brace, glob and tilde expansion are included because the shell turns `--pr{e,e}=sh` or `*` (next to a
 * file named `--pre=sh`) into an option the words checked here do not show; history and comments likewise.
 */
const SHELL_SYNTAX = /[;&|`<>()$\n\r{}*?[\]~!#]/;

function commandOf(input: unknown): string | null {
  const command = isRecord(input) ? str(input.command)?.trim() : undefined;
  return command ? command : null;
}

/** The folder a shell request says it runs in (Codex sends one; Claude's Bash runs in the session's folder). */
function commandCwd(input: unknown): string | null {
  return (isRecord(input) ? str(input.cwd) : undefined) ?? null;
}

/** A command's words, with the quotes and backslashes the shell removes. */
const wordsOf = (command: string): string[] => command.split(/\s+/).map((w) => w.replace(/['"\\]/g, ''));

/** The read-only program a command runs, or null when it is anything else. */
function readOnlyProgram(command: string): string | null {
  if (SHELL_SYNTAX.test(command)) return null;
  const [program = '', ...rest] = wordsOf(command);
  const refused = READ_ONLY.get(program);
  if (refused === undefined) return null;
  // quotes and backslashes do not hide an option from the shell, so they must not hide it here
  if (refused && rest.some((arg) => refused.test(arg))) return null;
  return program;
}

/**
 * Whether every file a read-only command can name lies inside the session's folder and outside its dot-paths, symlinks resolved:
 * the folder it runs in, each argument, and each option value. Words that are not files (a grep pattern) count as file names,
 * which only makes it ask more often.
 */
function readsInside(command: string, where: string | null, sessionCwd: string | null): boolean {
  if (!sessionCwd) return false;
  const base = resolve(sessionCwd, where ?? '.');
  if (!plainPathInside(sessionCwd, base)) return false;
  const [program = '', ...rest] = wordsOf(command);
  const takesValue = VALUE_OPTIONS.get(program) ?? '';
  for (const word of rest) {
    if (!word) continue;
    let path = word;
    if (word.startsWith('-')) {
      if (!PLAIN_OPTION.test(word) || gluedValue(word, takesValue)) return false;
      const at = word.indexOf('=');
      if (at < 0) continue;
      path = word.slice(at + 1);
      if (!path) continue;
    }
    if (!plainPathInside(sessionCwd, resolve(base, path))) return false;
  }
  return true;
}

/** Whether a short option cluster such as `-nfname` carries a value other than a number. */
function gluedValue(word: string, takesValue: string): boolean {
  if (word.startsWith('--')) return false;
  const at = [...word.slice(1)].findIndex((ch) => takesValue.includes(ch));
  if (at < 0) return false;
  const value = word.slice(at + 2);
  return value !== '' && !/^\d+$/.test(value);
}

function shellScopeAllows(scope: string, command: string, where: string | null, sessionCwd: string | null): boolean {
  const body = scope.slice(1);
  if (scope.startsWith(EXACT)) return where === null && command === body;
  if (scope.startsWith(EXACT_IN)) return where !== null && body === JSON.stringify([where, command]);
  if (!scope.startsWith(PREFIX) || readOnlyProgram(command) !== body) return false;
  return NO_FILES.has(body) || readsInside(command, where, sessionCwd);
}

function shellScope(command: string, where: string | null, sessionCwd: string | null): string {
  const program = readOnlyProgram(command);
  // without a folder, a program rule would cover nothing
  if (program && (NO_FILES.has(program) || sessionCwd)) return `${PREFIX}${program}`;
  return where === null ? `${EXACT}${command}` : `${EXACT_IN}${JSON.stringify([where, command])}`;
}

/** The URL a navigate or new_tab call loads; a new tab without a URL is blank. Null when the input names none. */
export function requestedPage(req: ApprovalRequest): string | null {
  if (!URL_BROWSER_TOOLS.includes(req.tool)) return null;
  const url = isRecord(req.input) ? req.input.url : undefined;
  if (req.tool === 'mcp__browser__new_tab' && (url === undefined || url === '')) return 'about:blank';
  return typeof url === 'string' ? browserUrl(url) : null;
}

/** The origin a navigate or new_tab call loads; null for a search, so one approved search does not approve every other. */
function urlOrigin(req: ApprovalRequest): string | null {
  const url = isRecord(req.input) ? req.input.url : undefined;
  if (req.tool === 'mcp__browser__new_tab' && (url === undefined || url === '')) return 'about:blank';
  return typeof url === 'string' ? browserOrigin(url) : null;
}

/** The tool a rule is stored under: navigate and new_tab share theirs, so an origin allowed for one holds for the other. */
export function ruleTool(tool: string): string {
  return URL_BROWSER_TOOLS.includes(tool) ? 'mcp__browser__navigate' : tool;
}

/** Null when the request cannot be remembered safely. */
export function ruleFor(req: ApprovalRequest, cwd: string | null): string | null {
  if (NEVER_REMEMBERED.has(req.tool)) return null;
  if (SHELL_TOOLS.has(req.tool)) {
    const command = commandOf(req.input);
    return command ? shellScope(command, commandCwd(req.input), cwd) : null;
  }
  if (FILE_TOOLS.has(req.tool)) return editsInside(req.input, cwd) ? IN_CWD : null;
  if (URL_BROWSER_TOOLS.includes(req.tool)) return urlOrigin(req);
  return WHOLE_TOOL;
}

export function isAllowed(scopes: readonly string[], req: ApprovalRequest, cwd: string | null): boolean {
  if (!scopes.length || NEVER_REMEMBERED.has(req.tool)) return false;
  if (SHELL_TOOLS.has(req.tool)) {
    const command = commandOf(req.input);
    const where = commandCwd(req.input);
    return !!command && scopes.some((s) => shellScopeAllows(s, command, where, cwd));
  }
  if (FILE_TOOLS.has(req.tool)) return scopes.includes(IN_CWD) && editsInside(req.input, cwd);
  if (URL_BROWSER_TOOLS.includes(req.tool)) {
    const origin = urlOrigin(req);
    return origin !== null && scopes.includes(origin);
  }
  return scopes.includes(WHOLE_TOOL);
}

/** What `ruleFor` would store, worded for the person who decides; null when nothing would be stored. */
export function describeRule(req: ApprovalRequest, cwd: string | null): ApprovalRule | null {
  const scope = ruleFor(req, cwd);
  if (scope === null) return null;
  if (SHELL_TOOLS.has(req.tool)) {
    if (scope.startsWith(PREFIX)) {
      const program = scope.slice(1);
      return NO_FILES.has(program) || !cwd ? { kind: 'program', label: program } : { kind: 'program', label: program, folder: cwd };
    }
    return { kind: 'command', label: commandOf(req.input) ?? '' };
  }
  if (scope === IN_CWD && cwd) return { kind: 'path', label: cwd };
  if (URL_BROWSER_TOOLS.includes(req.tool)) return { kind: 'origin', label: scope };
  return { kind: 'tool', label: req.tool };
}
