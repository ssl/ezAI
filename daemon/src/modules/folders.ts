// Settings › Folders: the folders ezAI may open (`fileRoots`). They bound the files module, the folder a session runs in and an
// account's extra folders (docs/security.md), so changing them needs scope admin. The first is where a new session starts.
import { realpathSync, statSync } from 'node:fs';
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { FolderListing, FolderRoot } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { expandHome, saveConfig } from '../core/config.ts';
import { errText } from '../lib/errors.ts';
import { isWithin } from '../lib/paths.ts';

const MAX_ROOTS = 50;
/** A folder with more subfolders than this shows the first ones by name. */
const MAX_LISTED = 2000;

const isDir = (abs: string): boolean => {
  try {
    return statSync(abs).isDirectory();
  } catch {
    return false;
  }
};

export const absRoot = (path: string): string => resolve(expandHome(path));

export function folderRoots(paths: readonly string[]): FolderRoot[] {
  return paths.map((path) => {
    const abs = absRoot(path);
    return { path, abs, exists: isDir(abs) };
  });
}

/** A folder as the user typed it: trimmed, without a trailing separator, absolute or starting with `~/`. */
function cleanPath(raw: string): string {
  const p = raw.trim();
  // keeps a root such as / or C:\ whole
  const stripped = p.replace(/[\\/]+$/, '');
  const trimmed = !stripped || stripped.endsWith(':') ? p : stripped;
  if (trimmed !== '~' && !trimmed.startsWith('~/') && !isAbsolute(trimmed))
    throw new ProtoErr('bad_request', `${raw.trim() || 'an empty name'} is not a full path: start it with / or ~/`);
  return trimmed;
}

/**
 * The new list, checked: at least one folder, no folder twice, and a folder that is not in the list yet must exist. One that is
 * there already may be missing (the default ~/Projects often is), so the others can still be changed.
 */
export function checkRoots(next: readonly string[], current: readonly string[]): string[] {
  if (!next.length) throw new ProtoErr('bad_request', 'keep at least one folder');
  if (next.length > MAX_ROOTS) throw new ProtoErr('bad_request', `at most ${MAX_ROOTS} folders`);
  const known = new Set(current.map(absRoot));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of next) {
    const path = cleanPath(raw);
    const abs = absRoot(path);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (!known.has(abs) && !isDir(abs)) throw new ProtoErr('bad_request', `${path} is not a folder on this computer`);
    out.push(path);
  }
  return out;
}

/** The accounts' extra folders that no folder of `roots` holds any more: Claude Code would get them without ezAI allowing them. */
function strayDirs(app: App, roots: readonly string[]): string | null {
  // extra folders are stored as real paths
  const abs = roots.map(absRoot).flatMap((r) => {
    try {
      return [r, realpathSync(r)];
    } catch {
      return [r];
    }
  });
  for (const p of app.config.profiles)
    for (const d of p.additionalDirectories ?? []) if (!abs.some((r) => isWithin(r, d))) return `${p.label}: ${d}`;
  return null;
}

export const foldersModule: Module = {
  name: 'folders',
  init(app: App) {
    const list = () => folderRoots(app.config.fileRoots);

    app.op('folders.get', { scope: 'admin', handler: list });

    app.op('folders.set', {
      scope: 'admin',
      params: S.obj({
        roots: { type: 'array', items: S.str({ minLength: 1, maxLength: 4096 }), maxItems: MAX_ROOTS },
      }),
      audit: (p: { roots: string[] }) => `folders: ${p.roots.join(', ')}`.slice(0, 500),
      handler: ({ roots }: { roots: string[] }) => {
        const next = checkRoots(roots, app.config.fileRoots);
        const stray = strayDirs(app, next);
        if (stray)
          throw new ProtoErr('conflict', `an account's extra folder would be outside every folder (${stray}); remove it there first`);
        app.config.fileRoots = next;
        saveConfig(app.config);
        return list();
      },
    });

    // outside the folders on purpose: picking a new one means looking beyond them. Names of folders only, never files or what is
    // in them, and only for admin, which can add any folder with folders.set anyway.
    app.op('folders.browse', {
      scope: 'admin',
      params: S.obj({ path: S.optStr({ minLength: 1, maxLength: 4096 }) }),
      handler: async ({ path }: { path?: string }): Promise<FolderListing> => {
        const start = path ? cleanPath(path) : homedir();
        let real: string;
        try {
          real = await realpath(absRoot(start));
        } catch {
          throw new ProtoErr('not_found', `${start} does not exist`);
        }
        if (!isDir(real)) throw new ProtoErr('bad_request', `${start} is not a folder`);
        let entries: import('node:fs').Dirent[];
        try {
          entries = await readdir(real, { withFileTypes: true });
        } catch {
          throw new ProtoErr('forbidden', `${start} cannot be read`);
        }
        const dirs = entries
          // a link to a folder counts as one; hidden folders (.git, .cache) are left out
          .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || (e.isSymbolicLink() && isDir(join(real, e.name)))))
          .map((e) => e.name)
          .sort((a, b) => a.localeCompare(b))
          .slice(0, MAX_LISTED)
          .map((name) => ({ name, path: join(real, name) }));
        return { path: real, dirs };
      },
    });

    app.op('folders.create', {
      scope: 'admin',
      params: S.obj({ path: S.str({ minLength: 1, maxLength: 4096 }) }),
      audit: (p: { path: string }) => `create folder ${p.path}`,
      // only a folder of the list: this is for a default such as ~/Projects that is not there yet
      handler: async ({ path }: { path: string }) => {
        const abs = absRoot(path);
        if (!app.config.fileRoots.some((r) => absRoot(r) === abs)) throw new ProtoErr('bad_request', `${path} is not one of the folders`);
        try {
          await mkdir(abs, { recursive: true, mode: 0o755 });
        } catch (e) {
          throw new ProtoErr('unavailable', `could not create ${path}: ${errText(e)}`);
        }
        return list();
      },
    });
  },
};
