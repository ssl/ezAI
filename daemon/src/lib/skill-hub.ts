// Skills from elsewhere: the search of skills.sh and skill folders in GitHub repositories, found the way the `skills` CLI
// finds them (vercel-labs/skills). Everything that comes back over the network is checked before use.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import type { SkillHubResult, SkillPreview } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { parseFrontmatter } from './frontmatter.ts';
import { isRecord } from './guards.ts';
import { isWithin } from './paths.ts';

export interface SkillHubUrls {
  skillsSh: string;
  githubApi: string;
  githubRaw: string;
}
export const SKILL_HUB_URLS: SkillHubUrls = {
  skillsSh: 'https://skills.sh',
  githubApi: 'https://api.github.com',
  githubRaw: 'https://raw.githubusercontent.com',
};

export const HUB_LIMITS = { files: 500, bytes: 20 * 1024 * 1024, results: 50, nameReads: 60, text: 100_000 } as const;
const TIMEOUT_MS = 15_000;
const TREE_BYTES = 16 * 1024 * 1024;
/** What is never part of a skill: the `skills` CLI skips the same folders. */
const SKIP = new Set(['.git', 'node_modules', '.DS_Store']);
const SEARCH_SKIP = new Set(['.git', 'node_modules', 'dist', 'build', '__pycache__']);
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const REF = /^[A-Za-z0-9._/-]{1,200}$/;
const SHA = /^[0-9a-f]{40}$/;
const CONTROL = /\p{Cc}/gu;

/** The `skills` CLI's slug of a skill name: what skills.sh calls its `skillId`. */
export function toSkillSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** A path inside a repository: no empty, `.` or `..` segment, no backslash, so joining it can never leave the target. */
export function safeRel(p: string): boolean {
  if (!p || p.length > 1024 || p.includes('\\') || p.includes('\0') || p.startsWith('/')) return false;
  return p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

const validRepo = (source: string) => {
  const [owner, repo, ...rest] = source.split('/');
  return !rest.length && !!owner && !!repo && OWNER.test(owner) && REPO.test(repo) && repo !== '.' && repo !== '..';
};

export interface SkillSource {
  source: string;
  ref?: string;
  path?: string;
}

/** A pasted GitHub URL or `owner/repo[/path]`; null for anything else. */
export function parseSource(input: string): SkillSource | null {
  const text = input.trim();
  if (/\s/.test(text)) return null;
  const url = URL.parse(/^(?:www\.)?github\.com\//i.test(text) ? `https://${text}` : text);
  let parts: string[];
  let ref: string | undefined;
  if (url && /^https?:$/.test(url.protocol)) {
    if (!['github.com', 'www.github.com'].includes(url.hostname.toLowerCase())) return null;
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts.length > 2) {
      if (parts[2] !== 'tree' && parts[2] !== 'blob') return null;
      ref = parts[3];
      parts = [parts[0] ?? '', parts[1] ?? '', ...parts.slice(4)];
    }
  } else if (/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+(?:\/[^/]+)*\/?$/.test(text)) {
    parts = text.split('/').filter(Boolean);
  } else return null;
  const [owner = '', repoRaw = '', ...rest] = parts;
  const repo = repoRaw.replace(/\.git$/, '');
  const source = `${owner}/${repo}`;
  if (!validRepo(source)) return null;
  if (ref !== undefined && (!REF.test(ref) || ref.includes('..'))) return null;
  if (rest.at(-1) === 'SKILL.md') rest.pop();
  const path = rest.join('/');
  if (path && !safeRel(path)) return null;
  return { source, ...(ref ? { ref } : {}), ...(path ? { path } : {}) };
}

/** One GET: no cookies, no redirects, a deadline and a cap on the body. */
async function get(url: string, what: string, maxBytes: number, accept = 'application/json'): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept, 'user-agent': 'ezAI' },
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ProtoErr('unavailable', `${what} could not be reached`);
  }
  if (res.status === 404) throw new ProtoErr('not_found', `${what}: not found`);
  if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0'))
    throw new ProtoErr('unavailable', `${what}: rate limit reached, try again later`);
  if (!res.ok) throw new ProtoErr('unavailable', `${what} answered ${res.status}`);
  const declared = Number(res.headers.get('content-length'));
  if (declared > maxBytes) throw new ProtoErr('bad_request', `${what}: too big`);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new ProtoErr('bad_request', `${what}: too big`);
      chunks.push(Buffer.from(chunk));
    }
  } catch (e) {
    if (e instanceof ProtoErr) throw e;
    throw new ProtoErr('unavailable', `${what} could not be read`);
  }
  return Buffer.concat(chunks);
}

async function getJson(url: string, what: string, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const body = await get(url, what, maxBytes);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new ProtoErr('unavailable', `${what}: not JSON`);
  }
}

const clean = (s: string) => s.replace(CONTROL, ' ').trim();

/** skills.sh's search. A shape this code does not know is "unavailable", never a half-read list. */
export async function searchSkillsSh(urls: SkillHubUrls, q: string): Promise<SkillHubResult[]> {
  const body = await getJson(`${urls.skillsSh}/api/search?q=${encodeURIComponent(q)}`, 'skills.sh').catch((e) => {
    // unreachable or rate-limited says so; any other answer is one this code does not know
    throw e instanceof ProtoErr && /could not be reached|rate limit/.test(e.message)
      ? e
      : new ProtoErr('unavailable', 'search unavailable');
  });
  if (!isRecord(body) || !Array.isArray(body.skills)) throw new ProtoErr('unavailable', 'search unavailable');
  const out: SkillHubResult[] = [];
  for (const s of body.skills) {
    if (!isRecord(s)) continue;
    const { source, skillId, name, installs } = s;
    if (typeof source !== 'string' || !validRepo(source)) continue;
    if (typeof skillId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(skillId)) continue;
    if (typeof name !== 'string' || !clean(name) || name.length > 200) continue;
    if (typeof installs !== 'number' || !Number.isInteger(installs) || installs < 0) continue;
    out.push({ source, skillId, name: clean(name), installs });
    if (out.length >= HUB_LIMITS.results) break;
  }
  if (body.skills.length && !out.length) throw new ProtoErr('unavailable', 'search unavailable');
  return out;
}

interface TreeEntry {
  path: string;
  size: number;
  link: boolean;
}
interface Repo {
  source: string;
  rev: string;
  files: TreeEntry[];
  truncated: boolean;
}

async function loadRepo(urls: SkillHubUrls, source: string, ref = 'HEAD'): Promise<Repo> {
  const api = `${urls.githubApi}/repos/${source}`;
  const commit = await getJson(`${api}/commits/${ref.split('/').map(encodeURIComponent).join('/')}`, `GitHub ${source}`);
  const rev = isRecord(commit) ? commit.sha : undefined;
  if (typeof rev !== 'string' || !SHA.test(rev)) throw new ProtoErr('unavailable', `GitHub ${source}: unexpected answer`);
  const tree = await getJson(`${api}/git/trees/${rev}?recursive=1`, `GitHub ${source}`, TREE_BYTES);
  if (!isRecord(tree) || !Array.isArray(tree.tree)) throw new ProtoErr('unavailable', `GitHub ${source}: unexpected answer`);
  const files: TreeEntry[] = [];
  for (const e of tree.tree) {
    // folders follow from the paths; submodules ('commit') are no files
    if (!isRecord(e) || e.type !== 'blob' || typeof e.path !== 'string') continue;
    const size = typeof e.size === 'number' && Number.isFinite(e.size) && e.size >= 0 ? e.size : 0;
    files.push({ path: e.path, size, link: e.mode === '120000' });
  }
  return { source, rev, files, truncated: tree.truncated === true };
}

const rawUrl = (urls: SkillHubUrls, repo: Repo, path: string) =>
  `${urls.githubRaw}/${repo.source}/${repo.rev}/${path.split('/').map(encodeURIComponent).join('/')}`;

/** The folders with a SKILL.md, best first: where the `skills` CLI looks, then (only when none is there) anywhere 5 deep. */
function skillDirs(repo: Repo, under?: string): { dir: string; rank: number }[] {
  const out: { dir: string; rank: number }[] = [];
  for (const f of repo.files) {
    if (f.link || !safeRel(f.path) || (f.path !== 'SKILL.md' && !f.path.endsWith('/SKILL.md'))) continue;
    const dir = f.path === 'SKILL.md' ? '' : f.path.slice(0, -'/SKILL.md'.length);
    if (under !== undefined) {
      if (dir !== under && !dir.startsWith(`${under}/`)) continue;
      const depth = dir === under ? 0 : dir.slice(under.length + 1).split('/').length;
      if (depth <= 5 && !dir.split('/').some((s) => SEARCH_SKIP.has(s))) out.push({ dir, rank: depth });
      continue;
    }
    const rank =
      dir === ''
        ? 0
        : /^skills\/[^/]+$/.test(dir)
          ? 1
          : /^skills\/[^/]+\/[^/]+$/.test(dir)
            ? 2
            : /^\.claude\/skills\/[^/]+$/.test(dir)
              ? 3
              : /^\.agents\/skills\/[^/]+$/.test(dir)
                ? 4
                : dir.split('/').length <= 5 && !dir.split('/').some((s) => SEARCH_SKIP.has(s))
                  ? 5
                  : -1;
    if (rank >= 0) out.push({ dir, rank });
  }
  const sorted = out.sort((a, b) => a.rank - b.rank || a.dir.localeCompare(b.dir));
  if (under !== undefined) return sorted;
  return sorted.some((d) => d.rank < 5) ? sorted.filter((d) => d.rank < 5) : sorted;
}

const mdOf = (dir: string) => (dir ? `${dir}/SKILL.md` : 'SKILL.md');
const folderName = (repo: Repo, dir: string) => (dir ? posix.basename(dir) : (repo.source.split('/')[1] ?? ''));

async function readText(urls: SkillHubUrls, repo: Repo, path: string): Promise<string> {
  return (await get(rawUrl(urls, repo, path), `GitHub ${repo.source}`, 1024 * 1024, 'text/plain')).toString('utf8');
}

async function names(urls: SkillHubUrls, repo: Repo, dirs: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const list = dirs.slice(0, HUB_LIMITS.nameReads);
  await inBatches(list, 8, async (dir) => {
    try {
      const name = parseFrontmatter((await readText(urls, repo, mdOf(dir))).slice(0, 8000)).fields.name;
      if (name) out.set(dir, clean(name));
    } catch {
      /* a SKILL.md that cannot be read names nothing */
    }
  });
  return out;
}

async function inBatches<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++] as T;
        await fn(item);
      }
    }),
  );
}

/** The skills of a repository, or of one folder of it, as search results. */
export async function listRepoSkills(urls: SkillHubUrls, src: SkillSource): Promise<SkillHubResult[]> {
  const repo = await loadRepo(urls, src.source, src.ref);
  const dirs = skillDirs(repo, src.path).slice(0, HUB_LIMITS.results);
  const named = await names(
    urls,
    repo,
    dirs.map((d) => d.dir),
  );
  return dirs.map(({ dir }) => {
    const name = named.get(dir) ?? folderName(repo, dir);
    return {
      source: repo.source,
      skillId: toSkillSlug(name) || toSkillSlug(folderName(repo, dir)) || 'skill',
      name,
      installs: null,
      path: dir,
      ref: repo.rev,
    };
  });
}

export interface WhichSkill {
  source: string;
  skillId?: string;
  path?: string;
  ref?: string;
}

export interface FoundSkill {
  repo: Repo;
  dir: string;
  preview: Omit<SkillPreview, 'installAs' | 'installed'>;
  /** Paths inside the folder, the files to copy. */
  files: TreeEntry[];
}

/** The one skill folder `which` names, with its files and SKILL.md. */
export async function findSkill(urls: SkillHubUrls, which: WhichSkill): Promise<FoundSkill> {
  if (!validRepo(which.source)) throw new ProtoErr('bad_request', 'source: owner/repo');
  if (which.path !== undefined && which.path !== '' && !safeRel(which.path))
    throw new ProtoErr('bad_request', 'path: not a path in the repository');
  if (which.ref !== undefined && (!REF.test(which.ref) || which.ref.includes('..')))
    throw new ProtoErr('bad_request', 'ref: not a git ref');
  const repo = await loadRepo(urls, which.source, which.ref);
  const has = new Set(repo.files.filter((f) => !f.link).map((f) => f.path));
  let dir: string | undefined;
  const under = which.path || undefined;
  if (which.path !== undefined && has.has(mdOf(which.path))) dir = which.path;
  else {
    const dirs = skillDirs(repo, under).map((d) => d.dir);
    const id = which.skillId;
    if (id) {
      dir = dirs.find((d) => folderName(repo, d) === id);
      if (dir === undefined) {
        const named = await names(urls, repo, dirs);
        dir = dirs.find((d) => {
          const n = named.get(d);
          return n !== undefined && (n === id || toSkillSlug(n) === id);
        });
      }
    } else if (dirs.length === 1) dir = dirs[0];
    else if (dirs.length > 1) throw new ProtoErr('bad_request', `${repo.source} has ${dirs.length} skills: pick one`);
  }
  if (dir === undefined)
    throw new ProtoErr(
      'not_found',
      `no skill ${which.skillId ?? ''} in ${repo.source}${repo.truncated ? ' (the repository is too big to search)' : ''}`.replace(
        '  ',
        ' ',
      ),
    );
  const prefix = dir ? `${dir}/` : '';
  const files: TreeEntry[] = [];
  for (const f of repo.files) {
    if (!f.path.startsWith(prefix)) continue;
    const rel = f.path.slice(prefix.length);
    if (rel.split('/').some((s) => SKIP.has(s))) continue;
    files.push({ path: rel, size: f.size, link: f.link });
  }
  const text = await readText(urls, repo, mdOf(dir));
  const fields = parseFrontmatter(text.slice(0, 8000)).fields;
  const kept = files.filter((f) => !f.link);
  const bytes = kept.reduce((n, f) => n + f.size, 0);
  const name = clean(fields.name ?? '') || folderName(repo, dir);
  return {
    repo,
    dir,
    files: kept,
    preview: {
      source: repo.source,
      skillId: which.skillId ?? (toSkillSlug(name) || 'skill'),
      name,
      description: clean(fields.description ?? ''),
      rev: repo.rev,
      path: dir,
      files: kept.map((f) => ({ path: f.path, size: f.size })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      links: files.filter((f) => f.link).map((f) => f.path),
      bytes,
      fits: kept.length <= HUB_LIMITS.files && bytes <= HUB_LIMITS.bytes,
      fields,
      text: text.slice(0, HUB_LIMITS.text),
    },
  };
}

/** Writes the files of a found skill into `to` (an empty folder). Links are left out; an unsafe path or too much refuses all of it. */
export async function downloadSkill(urls: SkillHubUrls, found: FoundSkill, to: string): Promise<void> {
  const tooMuch = () => new ProtoErr('bad_request', `a skill to install is limited to ${HUB_LIMITS.files} files and 20 MB`);
  if (found.files.length > HUB_LIMITS.files || found.preview.bytes > HUB_LIMITS.bytes) throw tooMuch();
  const root = resolve(to);
  for (const f of found.files) {
    if (!safeRel(f.path) || !isWithin(root, resolve(root, f.path)))
      throw new ProtoErr('bad_request', `refused: the path ${JSON.stringify(f.path.slice(0, 200))} leaves the skill folder`);
  }
  if (!found.files.some((f) => f.path === 'SKILL.md')) throw new ProtoErr('bad_request', 'the folder has no SKILL.md');
  let left = HUB_LIMITS.bytes;
  const prefix = found.dir ? `${found.dir}/` : '';
  await inBatches(found.files, 8, async (f) => {
    // what the tree said is not trusted: the bodies count against the cap as they arrive
    const body = await get(rawUrl(urls, found.repo, prefix + f.path), `GitHub ${found.repo.source}`, Math.max(0, left)).catch((e) => {
      throw e instanceof ProtoErr && e.code === 'bad_request' ? tooMuch() : e;
    });
    left -= body.byteLength;
    if (left < 0) throw tooMuch();
    const file = join(root, f.path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body, { flag: 'wx' });
  });
}
