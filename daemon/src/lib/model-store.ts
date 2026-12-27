// The model store: which Ollama library models fit this computer. The list is curated (model-catalog-data.ts); the registry
// confirms each tag and its exact size, since ollama.com has no API for its library. Everything from the network is checked.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { arch, cpus, homedir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import type { CatalogModel, ModelFit, ModelHardware, ModelUse, StoreModel } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { searchPath } from './bin-path.ts';
import { mapLimit } from './concurrency.ts';
import { isRecord } from './guards.ts';
import { get } from './skill-hub.ts';

export const MODEL_REGISTRY = 'https://registry.ollama.ai';
const GIB = 1024 ** 3;
/** What a model takes beyond its file: the context and the runtime. */
export const OVERHEAD = 1.2;

/** `sysctl a b c` output: one `name: value` per line; a name it does not know is missing. */
export function parseSysctl(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^(\w+(?:\.\w+)+): (.*)$/.exec(line.trim());
    if (m?.[1] && m[2] !== undefined) out[m[1]] = m[2].trim();
  }
  return out;
}

/** `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader`: "NVIDIA GeForce RTX 4090, 24564 MiB" per GPU. Other lines are left out. */
export function parseNvidiaSmi(text: string): { name: string; memory: number }[] {
  const out: { name: string; memory: number }[] = [];
  for (const line of text.split('\n')) {
    const m = /^(.+),\s*(\d+)\s*MiB$/.exec(line.trim());
    if (!m?.[1] || !m[2]) continue;
    const name = m[1].trim().slice(0, 100);
    const memory = Number(m[2]) * 1024 * 1024;
    if (name && memory > 0) out.push({ name, memory });
  }
  return out;
}

export interface HardwareFacts {
  platform: string;
  arch: string;
  memory: number;
  cpu?: string;
  sysctl: Record<string, string>;
  gpus: { name: string; memory: number }[];
  diskFree: number | null;
}

/**
 * Apple Silicon shares its memory with the GPU, and macOS lets the GPU wire about two thirds of it (three quarters above 36 GB)
 * unless iogpu.wired_limit_mb says otherwise. An NVIDIA GPU runs a model in its VRAM, and slowly with system memory beyond it.
 * Without either, a model runs on the CPU from half the memory.
 */
export function hardwareFrom(f: HardwareFacts): ModelHardware {
  const chip = f.sysctl['machdep.cpu.brand_string'] || f.cpu || undefined;
  const memory = Number(f.sysctl['hw.memsize']) || f.memory;
  const unified = f.platform === 'darwin' && f.arch === 'arm64';
  const vram = f.gpus.reduce((n, g) => n + g.memory, 0);
  let fast: number, max: number;
  if (unified) {
    const wired = Number(f.sysctl['iogpu.wired_limit_mb']) * 1024 * 1024;
    fast = wired > 0 ? Math.min(wired, memory) : memory * (memory > 36 * GIB ? 0.75 : 2 / 3);
    max = Math.max(fast, memory * 0.9);
  } else if (vram) {
    fast = vram;
    max = vram + memory / 2;
  } else {
    fast = memory / 2;
    max = memory * 0.9;
  }
  return {
    platform: f.platform,
    arch: f.arch,
    ...(chip ? { chip: chip.trim().slice(0, 100) } : {}),
    memory,
    unified,
    gpus: f.gpus,
    fast: Math.floor(fast),
    max: Math.floor(max),
    diskFree: f.diskFree,
  };
}

/** Output of a program, or null when it is not there, fails or takes over 3 seconds. A failing sysctl still prints what it knows. */
export const runQuiet = (cmd: string, args: string[]): Promise<string | null> =>
  new Promise((res) => {
    execFile(cmd, args, { timeout: 3000, maxBuffer: 64 * 1024, env: { ...process.env, PATH: searchPath() } }, (err, stdout) => {
      if (!err) return res(String(stdout));
      res(cmd === 'sysctl' && stdout ? String(stdout) : null);
    });
  });

/** Where Ollama keeps its models: OLLAMA_MODELS, the user's ~/.ollama, or the Linux service's folder. */
export function ollamaModelsDir(env = process.env, home = homedir()): string {
  if (env.OLLAMA_MODELS) return env.OLLAMA_MODELS;
  const own = join(home, '.ollama', 'models');
  const service = '/usr/share/ollama/.ollama/models';
  return !existsSync(own) && existsSync(service) ? service : own;
}

/** Free bytes on the disk of `dir` (or of its nearest folder that exists). */
export async function freeSpace(dir: string): Promise<number | null> {
  let at = dir;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    const s = await statfs(at);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

export interface HardwareIo {
  platform?: string;
  arch?: string;
  run?: (cmd: string, args: string[]) => Promise<string | null>;
  modelsDir?: string;
}

export async function readHardware(io: HardwareIo = {}): Promise<ModelHardware> {
  const platform = io.platform ?? process.platform;
  const run = io.run ?? runQuiet;
  const [sysctl, smi, diskFree] = await Promise.all([
    platform === 'darwin' ? run('sysctl', ['machdep.cpu.brand_string', 'hw.memsize', 'iogpu.wired_limit_mb']) : null,
    platform === 'darwin' ? null : run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader']),
    freeSpace(io.modelsDir ?? ollamaModelsDir()),
  ]);
  return hardwareFrom({
    platform,
    arch: io.arch ?? arch(),
    memory: totalmem(),
    cpu: cpus()[0]?.model,
    sysctl: parseSysctl(sysctl ?? ''),
    gpus: parseNvidiaSmi(smi ?? ''),
    diskFree,
  });
}

/** readHardware, asked at most once a minute. */
export function cachedHardware(read: () => Promise<ModelHardware> = readHardware): () => Promise<ModelHardware> {
  let last: { at: number; hw: Promise<ModelHardware> } | null = null;
  return () => {
    if (!last || Date.now() - last.at > 60_000) {
      const hw = read();
      last = { at: Date.now(), hw };
      hw.catch(() => {
        last = null;
      });
    }
    return last.hw;
  };
}

type Sized = Pick<CatalogModel, 'size' | 'sizeMax'>;
/** The bytes a model needs: its largest build, plus room for the context. */
export const need = (m: Sized): number => (m.sizeMax ?? m.size) * OVERHEAD;

export function fitOf(m: Sized, hw: ModelHardware): ModelFit {
  if (hw.diskFree !== null && (m.sizeMax ?? m.size) > hw.diskFree) return 'no_space';
  const n = need(m);
  return n <= hw.fast ? 'runs' : n <= hw.max ? 'tight' : 'too_big';
}

/** Per use, the biggest model that runs well: within a curated list of current models, size is the best guess at quality. */
export function picksFor(models: StoreModel[]): Partial<Record<'chat' | 'code' | 'small', string>> {
  const out: Partial<Record<'chat' | 'code' | 'small', string>> = {};
  for (const use of ['chat', 'code', 'small'] as const satisfies ModelUse[]) {
    const best = models
      .filter((m) => m.fit === 'runs' && m.uses.includes(use))
      .sort((a, b) => (b.sizeMax ?? b.size) - (a.sizeMax ?? a.size))[0];
    if (best) out[use] = best.name;
  }
  return out;
}

/** The bytes of a registry manifest (Docker v2), or null for a shape this code does not know. */
export function manifestSize(body: unknown): number | null {
  if (!isRecord(body) || body.schemaVersion !== 2 || !Array.isArray(body.layers) || !body.layers.length) return null;
  let size = 0,
    model = false;
  for (const l of body.layers) {
    if (!isRecord(l) || typeof l.mediaType !== 'string' || typeof l.size !== 'number' || !Number.isSafeInteger(l.size) || l.size < 0)
      return null;
    if (/^application\/vnd\.ollama\.image\.(model|tensor)$/.test(l.mediaType)) model = true;
    size += l.size;
  }
  return model && size > 0 && Number.isSafeInteger(size) ? size : null;
}

export const MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json';

/** One tag in the registry: its size, 'gone' when the registry does not have it, null when it could not tell. */
export async function checkTag(registry: string, name: string, stop?: AbortSignal): Promise<number | 'gone' | null> {
  const [family = '', tag = 'latest'] = name.split(':');
  try {
    const body = await get(
      `${registry}/v2/library/${encodeURIComponent(family)}/manifests/${encodeURIComponent(tag)}`,
      'registry',
      4 * 1024 * 1024,
      MANIFEST,
      stop,
    );
    return manifestSize(JSON.parse(body.toString('utf8')));
  } catch (e) {
    return e instanceof ProtoErr && e.code === 'not_found' ? 'gone' : null;
  }
}

/** The catalog with the sizes the registry gives now; `live` when every tag answered. A tag that is gone is left out. */
export async function refreshCatalog(
  registry: string,
  list: CatalogModel[],
  stop?: AbortSignal,
): Promise<{ models: CatalogModel[]; live: boolean }> {
  const checked = await mapLimit(list, 6, (m) => checkTag(registry, m.name, stop));
  const models: CatalogModel[] = [];
  for (const [i, m] of list.entries()) {
    const r = checked[i];
    if (r === 'gone') continue;
    if (typeof r !== 'number') {
      models.push(m);
      continue;
    }
    const { sizeMax, ...rest } = m;
    models.push(sizeMax !== undefined && sizeMax > r ? { ...rest, size: r, sizeMax } : { ...rest, size: r });
  }
  return { models, live: checked.every((r) => r !== null) };
}
