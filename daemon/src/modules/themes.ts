import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Theme, ThemeMeta } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Module } from '../core/app.ts';
import { ProtoErr } from '../core/app.ts';
import { ezaiHome } from '../core/config.ts';
import { PACKAGE_ROOT } from '../lib/package.ts';

const THEMES_ROOT = join(PACKAGE_ROOT, 'web', 'themes');
/** A user theme with the same id overrides a built-in. */
const userThemesDir = (): string => join(ezaiHome(), 'themes');

const ID_RE = /^[a-z0-9-]+$/;
const TOKEN_RE = /^[a-z0-9-]+$/;
const BAD_VALUE_RE = /[;{}<>]/;
const MAX_FILE = 256 * 1024;
const MAX_TOKEN_VALUE = 500;

function isValidThemeId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 64 && ID_RE.test(id);
}
function isValidTokenName(k: string): boolean {
  return TOKEN_RE.test(k) && k.length <= 64;
}
function isValidTokenValue(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_TOKEN_VALUE && !BAD_VALUE_RE.test(v);
}

/** Relative path to an extra stylesheet: no scheme, no "..", no leading slash. */
function isValidCssPath(p: unknown): p is string {
  return typeof p === 'string' && p.length <= 200 && /^[A-Za-z0-9._\-/]+$/.test(p) && !p.startsWith('/') && !p.split('/').includes('..');
}

interface RawTheme {
  id: string;
  name: string;
  mode: 'dark' | 'light';
  extends?: string;
  tokens: Record<string, string>;
  css?: string;
}

/** Returns the sanitized theme or an error string. */
export function parseTheme(raw: unknown): RawTheme | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'theme must be an object';
  const o = raw as Record<string, unknown>;
  if (!isValidThemeId(o.id)) return 'invalid id';
  if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 100) return 'invalid name';
  if (o.mode !== 'dark' && o.mode !== 'light') return 'invalid mode';
  if (o.extends !== undefined && !isValidThemeId(o.extends)) return 'invalid extends';
  if (typeof o.tokens !== 'object' || o.tokens === null || Array.isArray(o.tokens)) return 'invalid tokens';
  const tokens: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.tokens as Record<string, unknown>)) {
    if (!isValidTokenName(k)) return `invalid token name: ${k.slice(0, 40)}`;
    if (!isValidTokenValue(v)) return `invalid value for token ${k}`;
    tokens[k] = v;
  }
  if (o.css !== undefined && !isValidCssPath(o.css)) return 'invalid css path';
  return { id: o.id, name: o.name, mode: o.mode, ...(o.extends ? { extends: o.extends } : {}), tokens, ...(o.css ? { css: o.css } : {}) };
}

function loadDir(dir: string, warn: (m: string) => void): Map<string, RawTheme> {
  const out = new Map<string, RawTheme>();
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort();
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const full = join(dir, f);
      if (statSync(full).size > MAX_FILE) {
        warn(`theme ${f}: file too large`);
        continue;
      }
      const t = parseTheme(JSON.parse(readFileSync(full, 'utf8')));
      if (typeof t === 'string') {
        warn(`theme ${f}: ${t}`);
        continue;
      }
      out.set(t.id, t);
    } catch (e) {
      warn(`theme ${f}: ${(e as Error).message}`);
    }
  }
  return out;
}

/** Read fresh on every call, so edits show up without a restart. */
export function loadThemes(opts: { builtinDir?: string; userDir?: string; warn?: (m: string) => void } = {}): Map<string, RawTheme> {
  const warn = opts.warn ?? (() => {});
  const all = loadDir(opts.builtinDir ?? THEMES_ROOT, warn);
  for (const [id, t] of loadDir(opts.userDir ?? userThemesDir(), warn)) all.set(id, t);
  return all;
}

/** Parent tokens first, child wins. Cycles and missing parents end the chain. */
export function resolveTheme(all: Map<string, RawTheme>, id: string): Theme | null {
  const leaf = all.get(id);
  if (!leaf) return null;
  const chain: RawTheme[] = [];
  const seen = new Set<string>();
  for (
    let cur: RawTheme | undefined = leaf;
    cur && !seen.has(cur.id) && chain.length < 16;
    cur = cur.extends ? all.get(cur.extends) : undefined
  ) {
    seen.add(cur.id);
    chain.push(cur);
  }
  const tokens: Record<string, string> = {};
  for (const t of [...chain].reverse()) Object.assign(tokens, t.tokens);
  const css = chain.find((t) => t.css)?.css;
  return {
    id: leaf.id,
    name: leaf.name,
    mode: leaf.mode,
    ...(leaf.extends ? { extends: leaf.extends } : {}),
    tokens,
    ...(css ? { css } : {}),
  };
}

export const themesModule: Module = {
  name: 'themes',
  init(app: App) {
    const load = () => loadThemes({ warn: (m) => app.log.warn(m) });
    app.op('themes.list', {
      scope: 'sessions',
      handler: (): ThemeMeta[] =>
        [...load().values()]
          .map((t) => ({ id: t.id, name: t.name, mode: t.mode, ...(t.extends ? { extends: t.extends } : {}) }))
          .sort((a, b) => a.id.localeCompare(b.id)),
    });
    app.op('themes.get', {
      scope: 'sessions',
      params: S.obj({ id: S.optStr({ maxLength: 64 }), themeId: S.optStr({ maxLength: 64 }) }),
      handler: (p: { id?: string; themeId?: string }): Theme => {
        const id = p.themeId ?? p.id;
        if (!isValidThemeId(id)) throw new ProtoErr('bad_request', 'invalid theme id');
        const t = resolveTheme(load(), id);
        if (!t) throw new ProtoErr('not_found', `unknown theme ${id}`);
        return t;
      },
    });
  },
};
