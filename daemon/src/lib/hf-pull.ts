// Installs a Hugging Face model in Ollama without Ollama's own download, which breaks on the hub's answers (ollama/ollama#20912):
// the files go straight from the hub into Ollama's store, which checks each against its digest.
import { setTimeout as sleep } from 'node:timers/promises';
import { ProtoErr } from '../core/app.ts';
import { download } from './download.ts';
import { isRecord } from './guards.ts';
import { MANIFEST } from './model-store.ts';
import type { Ollama } from './ollama.ts';
import { get } from './skill-hub.ts';

export interface PullStep {
  status: string;
  completed?: number;
  total?: number;
}
interface Layer {
  kind: 'model' | 'projector' | 'template' | 'params' | 'system';
  digest: string;
  size: number;
}

const NAME = /^(?:hf\.co|huggingface\.co)\/([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)(?::([\w.-]+))?$/i;
const KIND = /^application\/vnd\.ollama\.image\.(model|projector|template|params|system)$/;
const TEXT_BYTES = 1024 * 1024;

export const hubName = (name: string): { repo: string; tag: string } | null => {
  const m = NAME.exec(name.trim());
  return m?.[1] ? { repo: m[1], tag: m[2] ?? 'latest' } : null;
};

async function layersOf(hub: string, repo: string, tag: string, signal: AbortSignal): Promise<Layer[]> {
  const body = await get(`${hub}/v2/${repo}/manifests/${encodeURIComponent(tag)}`, 'Hugging Face', 4 * TEXT_BYTES, MANIFEST, signal).catch(
    (e) => {
      throw e instanceof ProtoErr && (e.code === 'not_found' || / answered 400$/.test(e.message))
        ? new ProtoErr('not_found', `Hugging Face has no ${repo}:${tag} for Ollama`)
        : e;
    },
  );
  let m: unknown = null;
  try {
    m = JSON.parse(body.toString('utf8'));
  } catch {}
  const layers = isRecord(m) && Array.isArray(m.layers) ? m.layers : [];
  const out = layers.flatMap((l): Layer[] => {
    const kind = isRecord(l) && typeof l.mediaType === 'string' ? KIND.exec(l.mediaType)?.[1] : undefined;
    if (!isRecord(l) || !kind) return [];
    if (typeof l.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(l.digest) || !Number.isSafeInteger(l.size) || Number(l.size) <= 0)
      return [];
    return [{ kind: kind as Layer['kind'], digest: l.digest, size: Number(l.size) }];
  });
  if (!out.some((l) => l.kind === 'model')) throw new ProtoErr('unavailable', 'Hugging Face answered with something else');
  return out;
}

export async function* pullFromHub(ollama: Ollama, hub: string, name: string, signal: AbortSignal): AsyncGenerator<PullStep> {
  const from = hubName(name);
  if (!from) throw new ProtoErr('bad_request', `${name} is not a model on Hugging Face`);
  const layers = await layersOf(hub, from.repo, from.tag, signal);
  const url = (l: Layer) => `${hub}/v2/${from.repo}/blobs/${l.digest}`;
  const files = layers.filter((l) => l.kind === 'model' || l.kind === 'projector');
  const total = files.reduce((n, l) => n + l.size, 0);
  // a caller that stops reading stops the download with it
  const stop = new AbortController();
  const both = AbortSignal.any([signal, stop.signal]);
  let before = 0;
  try {
    for (const l of files) {
      if (!(await ollama.hasBlob(l.digest))) {
        let got = 0;
        let ended = false;
        const sent = ollama.putBlob(
          l.digest,
          l.size,
          download(url(l), l.size, both, (n) => {
            got = n;
          }),
          both,
        );
        const end = sent.finally(() => {
          ended = true;
        });
        end.catch(() => {});
        while (!ended) {
          yield { status: 'pulling', completed: before + got, total };
          await Promise.race([end, sleep(200)]);
        }
        await end;
      }
      before += l.size;
    }
    const text = async (kind: Layer['kind']) => {
      const l = layers.find((x) => x.kind === kind);
      if (!l || l.size > TEXT_BYTES) return undefined;
      const parts: Uint8Array[] = [];
      for await (const c of download(url(l), l.size, both, () => {})) parts.push(c);
      return Buffer.concat(parts).toString('utf8');
    };
    const [template, system, params] = await Promise.all([text('template'), text('system'), text('params')]);
    let parameters: unknown;
    try {
      parameters = params === undefined ? undefined : JSON.parse(params);
    } catch {}
    yield { status: 'installing', completed: total, total };
    await ollama.create(
      {
        model: name,
        files: Object.fromEntries(files.map((l, i) => [`${l.kind}-${i}.gguf`, l.digest])),
        ...(template ? { template } : {}),
        ...(system ? { system } : {}),
        ...(isRecord(parameters) ? { parameters } : {}),
      },
      both,
    );
  } finally {
    stop.abort();
  }
}
