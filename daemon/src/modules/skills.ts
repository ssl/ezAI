// Skills: the folders in ezAI's skills folder (one per skill, with a SKILL.md). The folder holds the skills themselves, the
// database only whether each is on and for which accounts. Claude Code and Codex find them through links in each account's
// config dir (profiles.syncSkills makes them); the other engines have no skills.
import { createHash } from 'node:crypto';
import {
  cpSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AccountScope, Skill, SkillDetail, SkillPreview } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { skillsDir, stagedSkillsDir } from '../core/config.ts';
import { migrate, rows } from '../core/db.ts';
import { parseFrontmatter, skillMarkdown } from '../lib/frontmatter.ts';
import { realOr, writeAtomic } from '../lib/fs.ts';
import { isWithin } from '../lib/paths.ts';
import {
  downloadSkill,
  type FoundSkill,
  findSkill,
  listRepoSkills,
  parseSource,
  searchSkillsSh,
  toSkillSlug,
  type WhichSkill,
} from '../lib/skill-hub.ts';
import { syncGlobalSkills } from '../sessions/workspace.ts';
import { checkScope, forgetRemovedAccounts, inScope, parseScope, scopeSchema } from './scope.ts';
import { resolveCwd } from './sessions/cwd.ts';

export interface SkillsService {
  /** Links the skills of these accounts (they share the dir) into a config dir and takes the others out; no file work when that set did not change. */
  sync(configDir: string, profileIds: string[]): void;
  /** Changes when the skills of an account change: part of a warm process's key. Null when there are none. */
  keyFor(profileId: string): string | null;
  /** The SKILL.md of each of ezAI's skills this account must not load (Codex also reads ~/.agents/skills on its own). */
  offFor(profileId: string): string[];
}

export const SKILL_LIMITS = {
  skills: 500,
  name: 64,
  description: 1024,
  text: 100_000,
  importFiles: 500,
  importBytes: 20 * 1024 * 1024,
} as const;
/** What Claude Code and Codex accept as a skill's name. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SKIP = new Set(['.git', 'node_modules', '.DS_Store']);

interface Found {
  id: string;
  folder: string;
  file: string;
  text: string;
  mtime: Date;
}

interface SeenText {
  mtimeMs: number;
  size: number;
  text: string;
}

/**
 * The skill folders, by name: a folder (or a link to one) with a SKILL.md, not hidden. A SKILL.md whose size and mtime are in
 * `seen` is not read again; `next` gets every one found.
 */
export function scanSkills(dir: string, seen?: Map<string, SeenText>, next?: Map<string, SeenText>): Found[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Found[] = [];
  for (const id of names.sort()) {
    if (id.startsWith('.') || out.length >= SKILL_LIMITS.skills) continue;
    const folder = join(dir, id);
    const file = join(folder, 'SKILL.md');
    try {
      if (!statSync(folder).isDirectory()) continue;
      const st = statSync(file);
      if (!st.isFile()) continue;
      const was = seen?.get(file);
      const text =
        was && was.mtimeMs === st.mtimeMs && was.size === st.size ? was.text : readFileSync(file, 'utf8').slice(0, SKILL_LIMITS.text * 2);
      next?.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
      out.push({ id, folder, file, text, mtime: st.mtime });
    } catch {
      /* not a skill */
    }
  }
  return out;
}

interface Row {
  id: string;
  enabled: number;
  scope: string;
}

/** Copies a folder without links, hidden files of git and node_modules; refuses one that is too big. */
function copySkill(from: string, to: string): void {
  let files = 0,
    bytes = 0;
  const plan: Array<[string, string | null]> = []; // [relative path, null for a folder]
  const walk = (rel: string, depth: number) => {
    if (depth > 8) throw new ProtoErr('bad_request', 'the folder is nested too deep for a skill');
    let entries: Dirent[];
    try {
      entries = readdirSync(join(from, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const r = join(rel, e.name);
      // a link could point out of the file roots
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        plan.push([r, null]);
        walk(r, depth + 1);
      } else if (e.isFile()) {
        files++;
        bytes += statSync(join(from, r)).size;
        if (files > SKILL_LIMITS.importFiles || bytes > SKILL_LIMITS.importBytes)
          throw new ProtoErr('bad_request', `a skill to import is limited to ${SKILL_LIMITS.importFiles} files and 20 MB`);
        plan.push([r, r]);
      }
    }
  };
  walk('', 0);
  // hidden, so a scan never lists it as a skill
  const tmp = join(dirname(to), `.${basename(to)}.${process.pid}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    for (const [rel, file] of plan) {
      if (file === null) mkdirSync(join(tmp, rel), { recursive: true });
      else writeFileSync(join(tmp, rel), readFileSync(join(from, file)));
    }
    renameSync(tmp, to);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

interface CreateParams {
  name: string;
  description: string;
  instructions?: string;
  enabled?: boolean;
  scope?: AccountScope;
}
interface ImportParams {
  path: string;
  enabled?: boolean;
  scope?: AccountScope;
}
interface InstallParams extends WhichSkill {
  scope?: AccountScope;
}
interface UpdateParams {
  id: string;
  text?: string;
  enabled?: boolean;
  scope?: AccountScope;
}

export const skillsModule: Module = {
  name: 'skills',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'skills_001',
        sql: `CREATE TABLE skill_settings (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, scope TEXT NOT NULL DEFAULT '"all"')`,
      },
    ]);
    const settings = () => new Map(rows<Row>(app.db, 'SELECT * FROM skill_settings').map((r) => [r.id, r]));
    const toSkill = (f: Found, r: Row | undefined): Skill => {
      const fm = parseFrontmatter(f.text).fields;
      return {
        id: f.id,
        name: fm.name || f.id,
        description: fm.description ?? '',
        folder: f.folder,
        enabled: r ? !!r.enabled : true,
        scope: r ? parseScope(r.scope) : 'all',
        updatedAt: f.mtime.toISOString(),
      };
    };
    // a turn asks for the keys of its account: an unchanged SKILL.md is not read again
    let texts = new Map<string, SeenText>();
    /** The shared folder's skills, then the staged ones (always off) that no shared skill shadows. */
    const found = () => {
      const next = new Map<string, SeenText>();
      const shared = scanSkills(skillsDir(), texts, next);
      const names = new Set(shared.map((f) => f.id));
      const out = [...shared, ...scanSkills(stagedSkillsDir(), texts, next).filter((f) => !names.has(f.id))];
      texts = next;
      return out;
    };
    const staged = (f: Found) => f.folder === join(stagedSkillsDir(), f.id);
    const all = (): Skill[] => {
      const s = settings();
      return found().map((f) => toSkill(f, s.get(f.id)));
    };
    const applies = (r: Row | undefined, profileId: string) => !r || (!!r.enabled && inScope(parseScope(r.scope), profileId));
    const mustFind = (id: string): Found => {
      const f = found().find((x) => x.id === id);
      if (!f) throw new ProtoErr('not_found', `unknown skill ${id}`);
      return f;
    };
    const one = (id: string): Skill => toSkill(mustFind(id), settings().get(id));

    /** What each config dir was last linked to. */
    const linkedSets = new Map<string, string>();
    /** Every account's config dir gets the new set at once, so Claude Code outside ezAI sees it too. */
    const resync = () => {
      const profiles = app.services.profiles;
      if (!profiles) return;
      linkedSets.clear();
      for (const p of profiles.list()) {
        try {
          profiles.syncSkills(p.id);
        } catch (e) {
          app.log.warn(`skills: could not update the skills of ${p.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };
    const changed = () => {
      resync();
      app.emit('skills.updated', { skills: all() }, 'sessions');
    };
    forgetRemovedAccounts(app, 'skill_settings', changed);

    const saveSettings = (id: string, enabled: boolean | undefined, scope: AccountScope | undefined) => {
      const cur = settings().get(id);
      const sc = checkScope(app, scope) ?? cur?.scope ?? JSON.stringify('all');
      const en = enabled ?? (cur ? !!cur.enabled : true);
      app.db
        .prepare(
          'INSERT INTO skill_settings (id, enabled, scope) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, scope = excluded.scope',
        )
        .run(id, en ? 1 : 0, sc);
    };
    const taken = (id: string) => !!lstatOrNull(join(skillsDir(), id)) || !!lstatOrNull(join(stagedSkillsDir(), id));
    const freshFolder = (id: string, into?: string): string => {
      if (!SKILL_NAME.test(id) || id.length > SKILL_LIMITS.name)
        throw new ProtoErr('bad_request', 'name: lower-case letters, digits and -, starting with a letter or digit, at most 64');
      const dir = into ?? skillsDir();
      mkdirSync(dir, { recursive: true });
      const folder = join(dir, id);
      if (taken(id)) throw new ProtoErr('conflict', `a skill named ${id} exists already`);
      if (found().length >= SKILL_LIMITS.skills) throw new ProtoErr('bad_request', `at most ${SKILL_LIMITS.skills} skills`);
      // settings of an earlier skill of this name do not carry over
      app.db.prepare('DELETE FROM skill_settings WHERE id = ?').run(id);
      return folder;
    };

    const svc: SkillsService = {
      sync(configDir, profileIds) {
        const s = settings();
        const wanted = (name: string) => profileIds.some((id) => applies(s.get(name), id));
        const set = JSON.stringify(scanSkills(skillsDir(), texts, texts).flatMap((f) => (wanted(f.id) ? [f.id] : [])));
        if (linkedSets.get(configDir) === set) return;
        syncGlobalSkills(skillsDir(), configDir, wanted);
        linkedSets.set(configDir, set);
      },
      keyFor(profileId) {
        const s = settings();
        const list = found();
        if (!list.length) return null;
        // the skills that are off count as well: Codex is told which of them to leave out
        const h = createHash('sha256');
        for (const f of list) h.update(applies(s.get(f.id), profileId) ? `+${f.id}\0${f.text}\0` : `-${f.id}\0`);
        return h.digest('hex').slice(0, 16);
      },
      offFor(profileId) {
        const s = settings();
        return found()
          .filter((f) => !applies(s.get(f.id), profileId))
          .map((f) => f.file);
      },
    };
    app.services.skills = svc;

    const id = S.str({ minLength: 1, maxLength: SKILL_LIMITS.name });

    app.op('skills.list', { scope: 'sessions', handler: () => ({ dir: skillsDir(), skills: all() }) });

    app.op('skills.get', {
      scope: 'sessions',
      params: S.obj({ id }),
      handler: ({ id }: { id: string }): SkillDetail => {
        const f = mustFind(id);
        return { ...toSkill(f, settings().get(id)), text: readFileSync(f.file, 'utf8') };
      },
    });

    app.op('skills.create', {
      scope: 'sessions',
      params: S.obj({
        name: S.str({ minLength: 1, maxLength: SKILL_LIMITS.name }),
        description: S.str({ minLength: 1, maxLength: SKILL_LIMITS.description }),
        instructions: S.optStr({ maxLength: SKILL_LIMITS.text - 2000 }),
        enabled: S.optBool(),
        scope: scopeSchema,
      }),
      audit: (p: CreateParams) => `create skill ${p.name.slice(0, 80)}`,
      handler: (p: CreateParams) => {
        const name = p.name.trim();
        if (!p.description.trim()) throw new ProtoErr('bad_request', 'description: empty');
        checkScope(app, p.scope);
        const folder = freshFolder(name);
        mkdirSync(folder);
        writeAtomic(join(folder, 'SKILL.md'), skillMarkdown(name, p.description, p.instructions ?? ''));
        saveSettings(name, p.enabled, p.scope);
        changed();
        return one(name);
      },
    });

    app.op('skills.import', {
      // it reads a folder of the file roots, and makes a skill like skills.create (scope sessions, checked in the handler)
      scope: 'files',
      params: S.obj({ path: S.str({ minLength: 1, maxLength: 4096 }), enabled: S.optBool(), scope: scopeSchema }),
      audit: (p: ImportParams) => `import skill from ${p.path.slice(0, 200)}`,
      handler: (p: ImportParams, { client }) => {
        if (!client.scopes.has('admin') && !client.scopes.has('sessions')) throw new ProtoErr('forbidden', 'missing scope sessions');
        const from = resolveCwd(app, p.path, false);
        if (!from) throw new ProtoErr('bad_request', 'path: empty');
        if (!statSync(from).isDirectory()) throw new ProtoErr('bad_request', 'path: not a folder');
        if ([skillsDir(), stagedSkillsDir()].some((d) => isWithin(realOr(d), from)))
          throw new ProtoErr('bad_request', 'path: this folder is in the skills folder already');
        const md = join(from, 'SKILL.md');
        if (!existsSync(md) || lstatSync(md).isSymbolicLink()) throw new ProtoErr('bad_request', 'path: the folder has no SKILL.md');
        const fm = parseFrontmatter(readFileSync(md, 'utf8').slice(0, 8000)).fields;
        const named = fm.name && SKILL_NAME.test(fm.name) ? fm.name : basename(from).toLowerCase();
        checkScope(app, p.scope);
        const folder = freshFolder(named);
        copySkill(from, folder);
        saveSettings(named, p.enabled, p.scope);
        changed();
        return one(named);
      },
    });

    /** The folder name an installed skill gets: its own name when that is a valid one, else the slug of it. */
    const installName = (f: FoundSkill): string => {
      const own = f.preview.name;
      for (const n of [own, toSkillSlug(own), f.preview.skillId, toSkillSlug(basename(f.dir) || f.repo.source.split('/')[1] || '')])
        if (n && SKILL_NAME.test(n) && n.length <= SKILL_LIMITS.name) return n;
      throw new ProtoErr('bad_request', 'the skill has no name ezAI can use as a folder');
    };
    const hub = () => app.engines.skillHub;
    const which = {
      source: S.str({ minLength: 3, maxLength: 200 }),
      skillId: S.optStr({ minLength: 1, maxLength: 200 }),
      path: S.optStr({ maxLength: 1024 }),
      ref: S.optStr({ minLength: 1, maxLength: 200 }),
    };

    app.op('skills.search', {
      scope: 'sessions',
      params: S.obj({ q: S.str({ minLength: 1, maxLength: 500 }) }),
      handler: ({ q }: { q: string }) => {
        const src = parseSource(q);
        if (src) return listRepoSkills(hub(), src);
        if (q.trim().length < 2) throw new ProtoErr('bad_request', 'q: at least 2 characters');
        return searchSkillsSh(hub(), q.trim());
      },
    });

    app.op('skills.preview', {
      scope: 'sessions',
      params: S.obj(which),
      handler: async (p: WhichSkill): Promise<SkillPreview> => {
        const f = await findSkill(hub(), p);
        let installAs = '';
        try {
          installAs = installName(f);
        } catch {
          /* shown without; the install says why */
        }
        return { ...f.preview, installAs, installed: !!installAs && taken(installAs) };
      },
    });

    app.op('skills.install', {
      scope: 'sessions',
      params: S.obj({ ...which, scope: scopeSchema }),
      audit: (p: InstallParams) => `install skill ${(p.skillId ?? p.path ?? '').slice(0, 80)} from ${p.source.slice(0, 120)}`,
      handler: async (p: InstallParams) => {
        checkScope(app, p.scope);
        const f = await findSkill(hub(), p);
        const named = installName(f);
        // checked before and after the download: a clash must not cost one, nor slip in during it
        freshFolder(named, stagedSkillsDir());
        const tmp = join(stagedSkillsDir(), `.${named}.${process.pid}.install`);
        rmSync(tmp, { recursive: true, force: true });
        mkdirSync(tmp, { recursive: true });
        try {
          await downloadSkill(hub(), f, tmp);
          const folder = freshFolder(named, stagedSkillsDir());
          renameSync(tmp, folder);
        } catch (e) {
          rmSync(tmp, { recursive: true, force: true });
          throw e;
        }
        // off until the user has looked at it and turns it on
        saveSettings(named, false, p.scope);
        changed();
        return one(named);
      },
    });

    app.op('skills.update', {
      scope: 'sessions',
      params: S.obj({ id, text: S.optStr({ minLength: 1, maxLength: SKILL_LIMITS.text }), enabled: S.optBool(), scope: scopeSchema }),
      audit: (p: UpdateParams) => `update skill ${p.id}`,
      handler: (p: UpdateParams) => {
        const f = mustFind(p.id);
        checkScope(app, p.scope);
        if (p.text !== undefined) {
          if (!p.text.trim()) throw new ProtoErr('bad_request', 'text: empty');
          writeAtomic(f.file, p.text);
        }
        if (p.enabled && staged(f)) {
          // turned on for the first time: only now does it go where other tools find it
          const to = join(skillsDir(), f.id);
          if (lstatOrNull(to)) throw new ProtoErr('conflict', `a skill named ${f.id} exists already in ${skillsDir()}`);
          mkdirSync(skillsDir(), { recursive: true });
          moveFolder(f.folder, to);
        }
        if (p.enabled !== undefined || p.scope !== undefined) saveSettings(p.id, p.enabled, p.scope);
        changed();
        return one(p.id);
      },
    });

    app.op('skills.delete', {
      scope: 'sessions',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `delete skill ${p.id}`,
      handler: ({ id }: { id: string }) => {
        const f = mustFind(id);
        // a link someone put in the folder goes, not what it points to
        if (lstatSync(f.folder).isSymbolicLink()) unlinkSync(f.folder);
        else rmSync(f.folder, { recursive: true, force: true });
        app.db.prepare('DELETE FROM skill_settings WHERE id = ?').run(id);
        changed();
        return {};
      },
    });
  },
};

function moveFolder(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    cpSync(from, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

function lstatOrNull(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}
