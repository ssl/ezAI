// Lookups for the composer: slash commands, skills and @file search.

import type { Stats } from 'node:fs';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { parseFrontmatter } from '../lib/frontmatter.ts';

export interface CommandInfo {
  name: string;
  description: string;
  kind: 'command' | 'skill';
  hint?: string;
}

function frontmatter(file: string): Record<string, string> {
  try {
    return parseFrontmatter(readFileSync(file, 'utf8').slice(0, 8000)).fields;
  } catch {
    return {};
  }
}

function scan(root: string, into: Map<string, CommandInfo>): void {
  try {
    for (const f of readdirSync(join(root, 'commands'))) {
      if (!f.endsWith('.md')) continue;
      const name = f.slice(0, -3);
      const fm = frontmatter(join(root, 'commands', f));
      into.set(name, {
        name,
        kind: 'command',
        description: fm.description ?? '',
        ...(fm['argument-hint'] ? { hint: fm['argument-hint'] } : {}),
      });
    }
  } catch {
    /* none */
  }
  try {
    for (const d of readdirSync(join(root, 'skills'))) {
      const fm = frontmatter(join(root, 'skills', d, 'SKILL.md'));
      if (fm.name || fm.description) into.set(fm.name ?? d, { name: fm.name ?? d, kind: 'skill', description: fm.description ?? '' });
    }
  } catch {
    /* none */
  }
}

/** The profile's own config dir, then the project's .claude (project wins). */
export function listCommands(cwd: string | null, configDir: string | null): CommandInfo[] {
  const m = new Map<string, CommandInfo>();
  if (configDir) scan(configDir, m);
  if (cwd) scan(join(cwd, '.claude'), m);
  return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', '__pycache__', '.venv', 'target', '.DS_Store']);
const MAX_FILES = 8000;
// directory symlinks are followed, so loops of them could otherwise keep the walk going without ever finding a file
const MAX_DIRS = 4000;

/** Bounded in files, folders and depth; build output and hidden folders are skipped. Asynchronous: a large tree must not hold up the daemon. */
async function walk(root: string): Promise<string[]> {
  const files: string[] = [];
  const stack = [root];
  let dirs = 0;
  while (stack.length && files.length < MAX_FILES && dirs++ < MAX_DIRS) {
    const dir = stack.pop();
    if (dir === undefined) break;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (SKIP.has(e.name) || (e.name.startsWith('.') && e.name !== '.claude')) continue;
      const full = join(dir, e.name);
      const st = e.isSymbolicLink() ? await stat(full).catch(() => null) : e;
      if (!st) continue;
      if (st.isDirectory()) {
        if (relative(root, full).split('/').length <= 8) stack.push(full);
      } else files.push(relative(root, full));
    }
  }
  return files;
}

/** Files under cwd whose path contains every word of q (case-insensitive), best (shortest, name-match) first. */
export type FileSearch = (cwd: string, q: string, limit?: number) => Promise<string[]>;

/** Keeps a short-lived listing per folder, so typing after @ does not walk the tree on every key. */
export function createFileSearch(opts: { ttlMs?: number; maxRoots?: number } = {}): FileSearch {
  const { ttlMs = 15_000, maxRoots = 8 } = opts;
  const cache = new Map<string, { at: number; files: Promise<string[]> }>(); // insertion order = age

  function list(root: string): Promise<string[]> {
    const now = Date.now();
    const hit = cache.get(root);
    if (hit && now - hit.at < ttlMs) return hit.files;
    for (const [key, entry] of cache) if (now - entry.at >= ttlMs) cache.delete(key);
    for (const key of cache.keys()) {
      if (cache.size < maxRoots) break;
      cache.delete(key);
    }
    const files = walk(root);
    cache.set(root, { at: now, files });
    return files;
  }

  return async (cwd, q, limit = 12) => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const rank = (f: string) => {
      const l = f.toLowerCase();
      const base = l.slice(l.lastIndexOf('/') + 1);
      return (words.every((w) => base.includes(w)) ? 0 : 1000) + f.length;
    };
    return (await list(cwd))
      .filter((f) => {
        const l = f.toLowerCase();
        return words.every((w) => l.includes(w));
      })
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, limit);
  };
}

/** A config dir gets a symlink per global skill that `wanted` lets through (default every one), and loses the links to the others. */
export function syncGlobalSkills(skillsDir: string, configDir: string, wanted: (name: string) => boolean = () => true): void {
  try {
    mkdirSync(skillsDir, { recursive: true });
    const target = join(configDir, 'skills');
    const linked = new Set(
      readdirSync(skillsDir).filter((n) => !n.startsWith('.') && existsSync(join(skillsDir, n, 'SKILL.md')) && wanted(n)),
    );
    // an engine without skills gets no folder for them
    if (!linked.size && !existsSync(target)) return;
    mkdirSync(target, { recursive: true });
    for (const name of linked) {
      const src = join(skillsDir, name);
      const link = join(target, name);
      let st: Stats | null;
      try {
        st = lstatSync(link);
      } catch {
        st = null;
      }
      if (st?.isSymbolicLink()) {
        if (readlinkSync(link) === src) continue;
        // unlink, not rm: rmSync leaves a link whose target is gone in place on Node 24.11
        unlinkSync(link);
      } else if (st) continue; // a real folder of the profile's own: leave it
      symlinkSync(src, link, 'dir');
    }
    // links into the global folder whose skill is gone
    for (const name of readdirSync(target)) {
      const link = join(target, name);
      try {
        if (lstatSync(link).isSymbolicLink() && readlinkSync(link).startsWith(join(skillsDir, sep)) && !linked.has(name)) unlinkSync(link);
      } catch {
        /* raced */
      }
    }
  } catch {
    /* skills are optional; never break a session over them */
  }
}

/** A relative path named in a chat rarely sits under the session's folder: try it, then search the roots outward, shallowest first. Of several hits the most recently changed wins. */
export async function locateRelative(
  rel: string,
  roots: string[],
  cwd?: string | null,
  maxDepth = 4,
  maxDirs = 4000,
): Promise<string | null> {
  const clean = rel.replace(/^\.\//, '');
  if (!clean || isAbsolute(clean) || clean.split('/').includes('..')) return null;
  const fileAt = async (path: string) => {
    const st = await stat(path).catch(() => null);
    return st?.isFile() ? { path, at: st.mtimeMs } : null;
  };
  if (cwd && (await fileAt(join(cwd, clean)))) return join(cwd, clean);
  let level = [...roots];
  let seen = 0;
  for (let depth = 0; depth <= maxDepth && level.length && seen < maxDirs; depth++) {
    const hits: { path: string; at: number }[] = [];
    const next: string[] = [];
    for (const dir of level) {
      if (++seen > maxDirs) break;
      const hit = await fileAt(join(dir, clean));
      if (hit) hits.push(hit);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const n of entries) if (n.isDirectory() && !SKIP.has(n.name) && !n.name.startsWith('.')) next.push(join(dir, n.name));
    }
    const newest = hits.sort((a, b) => b.at - a.at)[0];
    if (newest) return newest.path;
    level = next;
  }
  return null;
}
