// Hugging Face's model search, limited to what runs here: GGUF models for Ollama and variants of the known image models.
// Read without an account; every answer is checked before use.
import type { HfBuild, HfBuilds, HfKind, HfModel, HfSort, ModelHardware } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { mapLimit } from './concurrency.ts';
import { isRecord, num, str } from './guards.ts';
import type { ImageFamily, OwnImageModel } from './image-models.ts';
import { fitOf, MANIFEST, manifestSize } from './model-store.ts';
import { get } from './skill-hub.ts';

export const HF_URL = 'https://huggingface.co';
/** Where the hub is and which image models have variants worth finding. */
export interface Hub {
  url: string;
  families: readonly ImageFamily[];
}
const RESULTS = 30;
const LIST_BYTES = 4 * 1024 * 1024;
const REPO = /^[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}$/;
const SORT: Record<HfSort, string> = { trending: 'trendingScore', downloads: 'downloads', new: 'createdAt' };
const QUANT = /(?:^|[-._])((?:UD-)?(?:IQ|Q|TQ)\d(?:_[A-Z0-9]+)*|BF16|F16|F32)$/i;
const SPLIT = /-\d{5}-of-\d{5}$/;
/** The largest build picked for the user; bigger ones cost more memory than they add. */
const GOOD_ENOUGH = 'Q4_K_M';

async function readJson(url: string): Promise<unknown> {
  const body = await get(url, 'Hugging Face', LIST_BYTES);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new ProtoErr('unavailable', 'Hugging Face: not JSON');
  }
}

const licenseOf = (card: unknown): string | undefined => {
  if (!isRecord(card)) return undefined;
  const l = str(card.license);
  return (l === 'other' ? (str(card.license_name) ?? l) : l)?.slice(0, 60);
};
const basesOf = (card: unknown): string[] => {
  const b = isRecord(card) ? card.base_model : undefined;
  return (Array.isArray(b) ? b : [b]).filter((x): x is string => typeof x === 'string');
};
const familyOf = (families: readonly ImageFamily[], card: unknown): ImageFamily | undefined => {
  const bases = basesOf(card).map((b) => b.toLowerCase());
  return families.find((f) => bases.includes(f.base.toLowerCase()));
};

/** What was typed or pasted, as the hub searches it: an address becomes the repository it names. */
export const searchText = (q: string): string =>
  q
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)\//i, '')
    .replace(/^([^/\s]+\/[^/\s:?#]+)[/:?#].*$/, '$1');

function readModel(hub: Hub, m: unknown): HfModel | null {
  if (!isRecord(m)) return null;
  const repo = str(m.id);
  // a gated repository cannot be downloaded without an account
  if (!repo || !REPO.test(repo) || /text-encoder/i.test(repo) || (m.gated !== false && m.gated !== undefined)) return null;
  const g = isRecord(m.gguf) ? m.gguf : {};
  const license = licenseOf(m.cardData);
  const params = num(g.total);
  const context = num(g.context_length);
  const family = familyOf(hub.families, m.cardData);
  return {
    repo,
    downloads: num(m.downloads) ?? 0,
    likes: num(m.likes) ?? 0,
    ...(license ? { license } : {}),
    // with an image model the count may be that of a part
    ...(params && !family ? { params } : {}),
    ...(context ? { context } : {}),
    ...(m.pipeline_tag === 'image-text-to-text' ? { vision: true } : {}),
    ...(family ? { family: family.name } : {}),
  };
}

export async function searchHub(hub: Hub, o: { kind: HfKind; q: string; sort: HfSort }): Promise<HfModel[]> {
  const ask = async (filter: string) => {
    const p = new URLSearchParams({ filter, sort: SORT[o.sort], limit: String(RESULTS) });
    const q = searchText(o.q);
    if (q) p.set('search', q);
    for (const f of ['gguf', 'downloads', 'likes', 'gated', 'cardData', 'pipeline_tag']) p.append('expand[]', f);
    const list = await readJson(`${hub.url}/api/models?${p}`);
    if (!Array.isArray(list)) throw new ProtoErr('unavailable', 'Hugging Face answered with something else');
    return list.flatMap((m) => readModel(hub, m) ?? []);
  };
  // `conversational`: it has a chat template, so Ollama can talk to it
  if (o.kind === 'text') return ask('gguf,conversational');
  const lists = await Promise.all(hub.families.map((f) => ask(`gguf,base_model:quantized:${f.base}`)));
  const all = [...new Map(lists.flat().map((m) => [m.repo, m])).values()].filter((m) => m.family);
  return o.sort === 'downloads' ? all.sort((a, b) => b.downloads - a.downloads).slice(0, RESULTS) : all.slice(0, RESULTS);
}

interface RepoFile {
  file: string;
  size: number;
  sha256: string;
}
interface Repo {
  repo: string;
  rev: string;
  gated: boolean;
  license?: string;
  family?: ImageFamily;
  files: RepoFile[];
}
async function readRepo(hub: Hub, repo: string): Promise<Repo> {
  if (!REPO.test(repo)) throw new ProtoErr('bad_request', 'a repository is named owner/name');
  const b = await readJson(`${hub.url}/api/models/${repo}?blobs=true`);
  const rev = isRecord(b) ? str(b.sha) : undefined;
  if (!isRecord(b) || !rev || !/^[0-9a-f]{40}$/.test(rev) || !Array.isArray(b.siblings))
    throw new ProtoErr('unavailable', 'Hugging Face answered with something else');
  const files = b.siblings.flatMap((s): RepoFile[] => {
    const file = isRecord(s) ? str(s.rfilename) : undefined;
    const size = isRecord(s) ? num(s.size) : undefined;
    const sha256 = isRecord(s) && isRecord(s.lfs) ? str(s.lfs.sha256) : undefined;
    if (!file || !/^[\w./+ -]{1,300}\.gguf$/.test(file) || file.split('/').includes('..')) return [];
    return size && size > 0 && sha256 && /^[0-9a-f]{64}$/.test(sha256) ? [{ file, size, sha256 }] : [];
  });
  const license = licenseOf(b.cardData);
  const family = familyOf(hub.families, b.cardData);
  return {
    repo,
    rev,
    gated: b.gated !== false && b.gated !== undefined,
    ...(license ? { license } : {}),
    ...(family ? { family } : {}),
    files,
  };
}

const stem = (file: string) => (file.split('/').at(-1) ?? file).replace(/\.gguf$/i, '');
/** `Qwen3-4B-Q4_K_M.gguf` → `Q4_K_M`; null when the name says none. */
export const quantOf = (file: string): string | null => QUANT.exec(stem(file))?.[1] ?? null;
/** What stands beside a model under the same quantization: projectors, draft models, text encoders. */
const HELPER = /mmproj|dflash|draft|eagle|imatrix|(?:^|[-_.])(?:mtp|vae|clip|t5|qwen\d*|encoder)(?=[-_.\d]|$)/i;
const DRAFT = /^(?:mmproj|dflash|mtp|draft|eagle\d*|imatrix)[-_.]|[-_.](?:mmproj|imatrix)(?=[-_.]|$)/i;

/** The bytes Ollama would download for a tag; 'gone' when the hub has no such model for it, null when it could not tell. */
async function tagSize(base: string, repo: string, tag: string): Promise<number | 'gone' | null> {
  try {
    const body = await get(`${base}/v2/${repo}/manifests/${encodeURIComponent(tag)}`, 'Hugging Face', LIST_BYTES, MANIFEST);
    return manifestSize(JSON.parse(body.toString('utf8')));
  } catch (e) {
    return e instanceof ProtoErr && (e.code === 'not_found' || / answered 400$/.test(e.message)) ? 'gone' : null;
  }
}

const PER_REPO = 40;

export async function repoBuilds(hub: Hub, o: { kind: HfKind; repo: string; hardware: ModelHardware | null }): Promise<HfBuilds> {
  const r = await readRepo(hub, o.repo);
  const whole = r.files.filter((f) => !SPLIT.test(stem(f.file))).sort((a, b) => a.size - b.size);
  const builds = (o.kind === 'image' ? imageBuilds(r, whole) : await textBuilds(hub.url, r, whole)).map(
    (b): HfBuild => ({ ...b, fit: o.hardware ? fitOf(b, o.hardware) : 'unknown' }),
  );
  const limit = builds.find((b) => b.label.toUpperCase().endsWith(GOOD_ENOUGH))?.size ?? builds.find((b) => /Q4_K/i.test(b.label))?.size;
  const pick = builds.filter((b) => (limit === undefined || b.size <= limit) && (b.fit === 'runs' || b.fit === 'unknown')).at(-1);
  return {
    repo: r.repo,
    ...(r.license ? { license: r.license } : {}),
    gated: r.gated,
    builds,
    pick: pick?.install ?? null,
    split: !builds.length && r.files.some((f) => SPLIT.test(stem(f.file))),
  };
}

/** The main file has the size of the family's own, from the smallest quantization to the full weights. */
const isMainFile = (family: ImageFamily, f: RepoFile): boolean => {
  const own = family.files.find((x) => x.slot === 'diffusion_model')?.size ?? 0;
  return f.size >= own * 0.4 && f.size <= own * 4 && !HELPER.test(stem(f.file));
};

function imageBuilds(r: Repo, files: RepoFile[]): Omit<HfBuild, 'fit'>[] {
  const family = r.family;
  if (!family) return [];
  const rest = family.files.reduce((n, f) => n + (f.slot === 'diffusion_model' ? 0 : f.size), 0);
  return files
    .filter((f) => isMainFile(family, f))
    .slice(0, PER_REPO)
    .map((f) => ({ label: quantOf(f.file) ?? stem(f.file), install: f.file, size: f.size + rest }));
}

/** Ollama asks for a quantization, not a file: only the hub knows which file it then gets, and which projector comes along. */
async function textBuilds(base: string, r: Repo, files: RepoFile[]): Promise<Omit<HfBuild, 'fit'>[]> {
  const models = files.filter((f) => !DRAFT.test(stem(f.file)));
  const tags = new Map<string, number>();
  for (const f of models) {
    const quant = quantOf(f.file);
    if (quant && !tags.has(quant)) tags.set(quant, f.size);
  }
  const only = models.length === 1 ? models[0] : undefined;
  if (!tags.size && only) tags.set('latest', only.size);
  const sizes = await mapLimit([...tags].slice(0, PER_REPO), 8, async ([tag, size]) => ({
    tag,
    size: (await tagSize(base, r.repo, tag)) ?? size,
  }));
  return sizes
    .flatMap(({ tag, size }) => {
      if (size === 'gone') return [];
      const whole = tag === 'latest' && only;
      return [{ label: whole ? stem(only.file) : tag, install: `hf.co/${r.repo}${whole ? '' : `:${tag}`}`, size }];
    })
    .sort((a, b) => a.size - b.size);
}

/** The variant `file` of `repo` is, with the size and hash the hub gives for it now. */
export async function ownModel(hub: Hub, repo: string, file: string): Promise<OwnImageModel> {
  const r = await readRepo(hub, repo);
  if (r.gated) throw new ProtoErr('forbidden', `${repo} is only for people its owner lets in`);
  if (!r.family) throw new ProtoErr('bad_request', `${repo} is not a variant of an image model ezAI can run`);
  const f = r.files.find((x) => x.file === file);
  if (!f || SPLIT.test(stem(file)) || !isMainFile(r.family, f)) throw new ProtoErr('not_found', `${repo} has no ${file}`);
  return {
    id: f.sha256.slice(0, 16),
    family: r.family.id,
    license: r.license ?? r.family.license,
    main: { slot: 'diffusion_model', repo: r.repo, rev: r.rev, ...f },
  };
}
