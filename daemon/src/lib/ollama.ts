// Ollama HTTP client (https://github.com/ollama/ollama/blob/main/docs/api.md).

import { ReadableStream } from 'node:stream/web';
import type { LocalModel } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { isRecord } from './guards.ts';
import { assertModelServer } from './model-server.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** Base64 images that go with this message (vision models). */
  images?: string[];
}
export interface ChatChunk {
  text: string;
  done: boolean;
  promptTokens?: number;
  outputTokens?: number;
}

export interface OllamaModelFacts {
  capabilities?: string[];
  contextLength?: number;
}

export class Ollama {
  base: string;
  constructor(base: string) {
    this.base = base.replace(/\/$/, '');
  }

  private async req(path: string, init: RequestInit = {}, timeoutMs = 10_000): Promise<Response> {
    await assertModelServer(this.base, 'Ollama');
    let res: Response;
    try {
      res = await fetch(this.base + path, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new ProtoErr('unavailable', `Ollama is not reachable at ${this.base}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ProtoErr(res.status === 404 ? 'not_found' : 'internal', `ollama ${path}: ${res.status} ${body.slice(0, 200)}`);
    }
    return res;
  }

  async version(): Promise<string> {
    return ((await (await this.req('/api/version')).json()) as { version: string }).version;
  }

  async list(): Promise<LocalModel[]> {
    const [tags, ps] = await Promise.all([
      this.req('/api/tags').then((r) => r.json() as Promise<ModelList>),
      this.req('/api/ps')
        .then((r) => r.json() as Promise<ModelList>)
        .catch((): ModelList => ({ models: [] })),
    ]);
    const loaded = new Set(named(ps).map((m) => m.name));
    return named(tags).map((m) => ({
      name: m.name,
      size: m.size,
      family: m.details?.family,
      parameterSize: m.details?.parameter_size,
      quantization: m.details?.quantization_level,
      modifiedAt: m.modified_at,
      loaded: loaded.has(m.name),
      capabilities: m.capabilities,
    }));
  }

  async ps(): Promise<LocalModel[]> {
    const ps = (await (await this.req('/api/ps')).json()) as ModelList;
    return named(ps).map((m) => ({ name: m.name, size: m.size, loaded: true }));
  }

  /** `contextLength` is the model's maximum, not the server's num_ctx, which the API does not tell. */
  async show(name: string): Promise<OllamaModelFacts> {
    const o: unknown = await (
      await this.req('/api/show', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name }),
      })
    ).json();
    if (!isRecord(o)) return {};
    const caps = Array.isArray(o.capabilities) ? o.capabilities.filter((c) => typeof c === 'string') : undefined;
    let contextLength: number | undefined;
    if (isRecord(o.model_info))
      for (const [k, v] of Object.entries(o.model_info))
        if (k.endsWith('.context_length') && typeof v === 'number' && v > 0) {
          contextLength = v;
          break;
        }
    return { ...(caps ? { capabilities: caps } : {}), ...(contextLength !== undefined ? { contextLength } : {}) };
  }

  /** The last chunk has done=true with token counts. */
  async *chat(model: string, messages: ChatMessage[], signal?: AbortSignal, options?: { think?: boolean }): AsyncGenerator<ChatChunk> {
    const res = await this.req(
      '/api/chat',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: signal ?? AbortSignal.timeout(30 * 60_000),
        body: JSON.stringify({ model, messages, stream: true, ...(options?.think === false ? { think: false } : {}) }),
      },
      30 * 60_000,
    );
    yield* ndjson(res, (o) => ({
      text: isRecord(o.message) && typeof o.message.content === 'string' ? o.message.content : '',
      done: !!o.done,
      promptTokens: o.done ? count(o.prompt_eval_count) : undefined,
      outputTokens: o.done ? count(o.eval_count) : undefined,
    }));
  }

  async *pull(name: string, signal?: AbortSignal): AsyncGenerator<{ status: string; completed?: number; total?: number }> {
    const res = await this.req(
      '/api/pull',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name, stream: true }),
        signal: signal ?? AbortSignal.timeout(6 * 3600_000),
      },
      6 * 3600_000,
    );
    yield* ndjson(res, (o) => {
      if (o.error) throw new ProtoErr('internal', String(o.error));
      return { status: typeof o.status === 'string' ? o.status : '', completed: count(o.completed), total: count(o.total) };
    });
  }

  async hasBlob(digest: string): Promise<boolean> {
    try {
      await this.req(`/api/blobs/${digest}`, { method: 'HEAD' });
      return true;
    } catch (e) {
      if (e instanceof ProtoErr && e.code === 'not_found') return false;
      throw e;
    }
  }

  /** Streams a file into Ollama's store, which refuses it when it does not match the digest. */
  async putBlob(digest: string, size: number, body: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<void> {
    let broke: unknown = null;
    async function* watched() {
      try {
        yield* body;
      } catch (e) {
        broke = e;
        throw e;
      }
    }
    try {
      const init = {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(size) },
        body: ReadableStream.from(watched()),
        // fetch wants this said for a body that is a stream; its types do not know it
        duplex: 'half',
        signal,
      };
      await this.req(`/api/blobs/${digest}`, init as RequestInit);
    } catch (e) {
      // why the source stopped says more than that the request did
      throw broke ?? e;
    }
  }

  /** Makes a model of files that are in its store. */
  async create(o: { model: string; files: Record<string, string> } & Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const res = await this.req('/api/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...o, stream: true }),
      signal,
    });
    for await (const line of ndjson(res, (x) => x)) if (line.error) throw new ProtoErr('internal', String(line.error).slice(0, 300));
  }

  async delete(name: string): Promise<void> {
    await this.req('/api/delete', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: name }),
    });
  }

  /** keep_alive 0 unloads the model from memory. */
  async unload(name: string): Promise<void> {
    await this.req(
      '/api/generate',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: name, keep_alive: 0 }) },
      60_000,
    );
  }
}

/** Ollama's answers, as far as ezAI reads them. */
interface ModelList {
  models?: Array<{
    name: string;
    size: number;
    modified_at?: string;
    capabilities?: string[];
    details?: { family?: string; parameter_size?: string; quantization_level?: string };
  }>;
}

const count = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

/** Every line of Ollama's streams is an object. Anything else means the stream is broken, and skipping it would silently drop text, so the stream ends there with an error. */
async function* ndjson<T>(res: Response, map: (o: Record<string, unknown>) => T): AsyncGenerator<T> {
  if (!res.body) throw new ProtoErr('internal', 'Ollama sent an answer without a body');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const parse = (line: string): Record<string, unknown> => {
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      o = null;
    }
    if (!isRecord(o) || Array.isArray(o))
      throw new ProtoErr('internal', `Ollama sent a line that is not a JSON object: ${line.slice(0, 80)}`);
    return o;
  };
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) yield map(parse(line));
      }
    }
    if (buf.trim()) yield map(parse(buf.trim()));
  } finally {
    // also when a line was bad or the caller stopped reading: let go of the connection
    await reader.cancel().catch(() => {});
  }
}

/** Ollama's answer is not ours: keep only entries that have a name. */
function named(list: ModelList): NonNullable<ModelList['models']> {
  return Array.isArray(list?.models) ? list.models.filter((m) => typeof m?.name === 'string') : [];
}
