// Which files a tool call touches, and whether they all lie inside the session's working folder, symlinks resolved.
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { isRecord, str } from '../lib/guards.ts';
import { isWithin } from '../lib/paths.ts';

/** Null when the input has an unknown shape. */
export function toolFilePaths(input: unknown): string[] | null {
  if (!isRecord(input)) return null;
  const paths: string[] = [];
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const p = str(input[key]);
    if (p) paths.push(p);
  }
  // Codex file changes: [{ path, kind: { move_path? } }]
  if (Array.isArray(input.changes)) {
    for (const change of input.changes) {
      const p = isRecord(change) ? str(change.path) : undefined;
      if (!p) return null;
      paths.push(p);
      const moved = isRecord(change) && isRecord(change.kind) ? str(change.kind.move_path) : undefined;
      if (moved) paths.push(moved);
    }
  }
  return paths.length ? paths : null;
}

/** `path` with its deepest existing ancestor resolved through symlinks; null when that cannot be told (a dangling symlink, an unreadable folder). */
export function realPathOf(path: string): string | null {
  let head = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...rest);
    } catch (e) {
      if (!isRecord(e) || e.code !== 'ENOENT') return null;
      // a symlink whose target does not exist yet: a write through it lands wherever it points
      try {
        lstatSync(head);
        return null;
      } catch {}
      const parent = dirname(head);
      if (parent === head) return null;
      rest.unshift(basename(head));
      head = parent;
    }
  }
}

/** A dot-file or dot-folder (`.git/config`, `.claude/settings.json`, `.mcp.json`, `.husky/*`, `.vscode/tasks.json`): config that makes git, an agent or an editor run code, or secrets such as `.env`. */
const hasDotName = (rel: string): boolean => rel.split(sep).some((part) => part.startsWith('.') && part !== '..');

/** Inside the folder both as written and with symlinks resolved (the folder's own too); with `noDots`, outside its dot-paths both ways. */
function within(cwd: string, path: string, noDots: boolean): boolean {
  const root = resolve(cwd);
  const full = resolve(cwd, path);
  if (!isWithin(root, full) || (noDots && hasDotName(relative(root, full)))) return false;
  const realRoot = realPathOf(root);
  const real = realPathOf(full);
  return !!realRoot && !!real && isWithin(realRoot, real) && !(noDots && hasDotName(relative(realRoot, real)));
}

export function insideCwd(cwd: string, path: string): boolean {
  return within(cwd, path, false);
}

/** Inside the folder and none of it a dot-path, also after symlinks: `gitdata -> .git` makes `gitdata/config` a dot-path. */
export function plainPathInside(cwd: string, path: string): boolean {
  return within(cwd, path, true);
}

/** False when there is no folder, or the input names no file. */
export function filesInside(input: unknown, cwd: string | null): boolean {
  const paths = cwd ? toolFilePaths(input) : null;
  return !!cwd && !!paths && paths.every((p) => insideCwd(cwd, p));
}

/** What a folder rule or accept-edits may let through without asking: inside the folder, none of it a dot-path. */
export function editsInside(input: unknown, cwd: string | null): boolean {
  const paths = cwd ? toolFilePaths(input) : null;
  return !!cwd && !!paths && paths.every((p) => plainPathInside(cwd, p));
}
