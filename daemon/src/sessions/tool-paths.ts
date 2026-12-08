// Which files a tool call touches, and whether they all lie inside the session's working folder.
import { relative, resolve, sep } from 'node:path';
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

/** Lexical check, no symlinks resolved: a symlink inside the folder that points outside counts as inside. */
export function insideCwd(cwd: string, path: string): boolean {
  return isWithin(resolve(cwd), resolve(cwd, path));
}

/** False when there is no folder, or the input names no file. */
export function filesInside(input: unknown, cwd: string | null): boolean {
  const paths = cwd ? toolFilePaths(input) : null;
  return !!cwd && !!paths && paths.every((p) => insideCwd(cwd, p));
}

/** A dot-file or dot-folder inside the folder (`.git/config`, `.claude/settings.json`, `.mcp.json`, `.husky/*`, `.vscode/tasks.json`): config that makes git, an agent or an editor run code. */
export function dotPathInside(cwd: string, path: string): boolean {
  return relative(resolve(cwd), resolve(cwd, path))
    .split(sep)
    .some((part) => part.startsWith('.') && part !== '..');
}

/** What a folder rule or accept-edits may let through without asking: inside the folder, none of it a dot-path. */
export function editsInside(input: unknown, cwd: string | null): boolean {
  const paths = cwd ? toolFilePaths(input) : null;
  return !!cwd && !!paths && paths.every((p) => insideCwd(cwd, p) && !dotPathInside(cwd, p));
}
