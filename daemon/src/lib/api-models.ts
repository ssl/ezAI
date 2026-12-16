// The model list of an API provider. Each provider shapes /models its own way; what it says about context, tools and images is
// read field by field, and what it does not say stays unknown.
import { ProtoErr } from '../core/app.ts';
import { type ApiTarget, apiHeaders, apiUrl, redactKey } from './api-presets.ts';
import { errText } from './errors.ts';
import { isRecord, num, str } from './guards.ts';
import { assertModelServer } from './model-server.ts';

export interface ApiModelInfo {
  id: string;
  label: string;
  contextWindow?: number;
  /** The most tokens one reply may have. */
  maxOutput?: number;
  tools?: boolean;
  images?: boolean;
}

const TIMEOUT_MS = 15_000;
const MAX_PAGES = 5;
const NOT_CHAT = /embed|whisper|tts|dall-e|moderation|rerank|transcribe|-audio|realtime|imagen|sora/i;
/** Together's and LM Studio's `type` of models that do not chat; Anthropic's entries say 'model'. */
const NOT_CHAT_TYPES = new Set(['embedding', 'embeddings', 'image', 'rerank', 'moderation', 'audio', 'transcribe', 'video']);
const CONTEXT_FIELDS = ['context_length', 'context_window', 'max_context_length', 'max_model_len', 'max_input_tokens'];

const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

function contextOf(m: Record<string, unknown>): number | undefined {
  const llama = llamaCppEntryContext(m);
  if (llama !== undefined) return llama;
  for (const f of CONTEXT_FIELDS) {
    const n = num(m[f]);
    if (n !== undefined && n > 0) return Math.floor(n);
  }
  const top = isRecord(m.top_provider) ? num(m.top_provider.context_length) : undefined;
  return top !== undefined && top > 0 ? Math.floor(top) : undefined;
}

/**
 * A llama.cpp entry: its `context_length` is the context the model was trained with, `meta.n_ctx` what the server was started
 * with, shared by its `--parallel` slots (named in `status.args` of a router's entry). Undefined for other servers.
 */
function llamaCppEntryContext(m: Record<string, unknown>): number | undefined {
  const n = isRecord(m.meta) ? num(m.meta.n_ctx) : undefined;
  if (n === undefined || n <= 0) return undefined;
  const args = isRecord(m.status) && Array.isArray(m.status.args) ? m.status.args.map(String) : [];
  const at = args.findIndex((a) => a === '--parallel' || a === '-np');
  const slots = at >= 0 ? Number(args[at + 1]) : 1;
  return Math.floor(n / (Number.isInteger(slots) && slots > 0 ? slots : 1));
}

// Anthropic's `max_tokens`, OpenRouter's `top_provider.max_completion_tokens`
const OUTPUT_FIELDS = ['max_tokens', 'max_output_tokens', 'max_completion_tokens'];

function maxOutputOf(m: Record<string, unknown>): number | undefined {
  for (const f of OUTPUT_FIELDS) {
    const n = num(m[f]);
    if (n !== undefined && n > 0) return Math.floor(n);
  }
  const top = isRecord(m.top_provider) ? num(m.top_provider.max_completion_tokens) : undefined;
  return top !== undefined && top > 0 ? Math.floor(top) : undefined;
}

function toolsOf(m: Record<string, unknown>): boolean | undefined {
  const params = strings(m.supported_parameters);
  if (params) return params.includes('tools');
  const caps = m.capabilities;
  if (Array.isArray(caps)) return caps.includes('tool_use') || caps.includes('tools');
  if (isRecord(caps)) return bool(caps.function_calling);
  return undefined;
}

function imagesOf(m: Record<string, unknown>): boolean | undefined {
  const modalities = isRecord(m.architecture) ? strings(m.architecture.input_modalities) : undefined;
  if (modalities) return modalities.includes('image');
  const caps = m.capabilities;
  if (Array.isArray(caps)) return caps.includes('vision');
  if (isRecord(caps)) return bool(caps.vision);
  return undefined;
}

function chatModel(m: Record<string, unknown>, id: string): boolean {
  if (NOT_CHAT.test(id)) return false;
  const type = str(m.type);
  if (type && NOT_CHAT_TYPES.has(type.toLowerCase())) return false;
  return !(isRecord(m.capabilities) && !Array.isArray(m.capabilities) && m.capabilities.completion_chat === false);
}

/** One entry of a /models answer; null when it is not a chat model or has no id. */
export function modelInfo(m: unknown): ApiModelInfo | null {
  if (!isRecord(m) || Array.isArray(m)) return null;
  const id = str(m.id);
  if (!id || !chatModel(m, id)) return null;
  const contextWindow = contextOf(m);
  const maxOutput = maxOutputOf(m);
  const tools = toolsOf(m);
  const images = imagesOf(m);
  return {
    id,
    label: str(m.display_name) || str(m.name) || id,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutput !== undefined ? { maxOutput } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(images !== undefined ? { images } : {}),
  };
}

/** The provider's own error message when it sent one. */
function providerMessage(body: string): string {
  try {
    const o: unknown = JSON.parse(body);
    if (isRecord(o)) {
      const msg = isRecord(o.error) ? str(o.error.message) : (str(o.error) ?? str(o.message) ?? str(o.detail));
      if (msg) return msg;
    }
  } catch {}
  return body;
}

export async function fetchApiModels(t: ApiTarget, signal?: AbortSignal): Promise<ApiModelInfo[]> {
  const fail = (msg: string) => new ProtoErr('unavailable', redactKey(msg, t.key));
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const get = async (url: string): Promise<Response> => {
    try {
      // a redirect could carry the key to another host
      return await fetch(url, {
        headers: apiHeaders(t),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      const why = timeout.aborted ? 'no answer in time' : errText(isRecord(e) && e.cause ? e.cause : e);
      throw fail(`could not reach ${new URL(url).host}: ${why}`);
    }
  };
  const anthropic = t.protocol === 'anthropic';
  let base = apiUrl(t, 'models');
  const page = (after: string | null) => {
    if (!anthropic) return base;
    const q = new URLSearchParams({ limit: '1000', ...(after ? { after_id: after } : {}) });
    return `${base}?${q}`;
  };
  await assertModelServer(t.baseUrl, 'the model server');
  let res = await get(page(null));
  if (res.status === 404) {
    await res.body?.cancel();
    base = anthropic ? `${t.baseUrl}/models` : `${t.baseUrl}/v1/models`;
    res = await get(page(null));
  }
  const llamaCpp = !anthropic && /llama\.cpp/i.test(res.headers.get('server') ?? '');
  const out = new Map<string, ApiModelInfo>();
  for (let n = 1; ; n++) {
    const text = await res.text().catch(() => '');
    if (!res.ok) throw fail(`${res.status} ${providerMessage(text).slice(0, 300)}`);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw fail(`the model list is not JSON: ${text.slice(0, 100)}`);
    }
    const list = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.data) ? body.data : null;
    if (!list) throw fail('the model list has no data');
    for (const m of list) {
      const info = modelInfo(m);
      if (info && !out.has(info.id)) out.set(info.id, info);
    }
    const next = anthropic && isRecord(body) && body.has_more === true ? str(body.last_id) : undefined;
    if (!next || n >= MAX_PAGES) break;
    res = await get(page(next));
  }
  // llama.cpp lists the context the model was trained with, not what the server was started with; /props says the latter
  if (llamaCpp && [...out.values()].some((m) => m.contextWindow === undefined)) {
    const window = await llamaCppContext(t.baseUrl, get);
    if (window) for (const m of out.values()) m.contextWindow ??= window;
  }
  return [...out.values()];
}

/** The context one request gets on a llama.cpp server (its --ctx-size shared by its slots); undefined when it does not say. */
async function llamaCppContext(baseUrl: string, get: (url: string) => Promise<Response>): Promise<number | undefined> {
  try {
    const res = await get(`${baseUrl.replace(/\/v1\/?$/, '')}/props`);
    if (!res.ok) {
      await res.body?.cancel();
      return undefined;
    }
    const props: unknown = await res.json();
    if (!isRecord(props)) return undefined;
    const gen = isRecord(props.default_generation_settings) ? props.default_generation_settings : {};
    const n = num(gen.n_ctx) ?? num(props.n_ctx);
    return n !== undefined && n > 0 ? Math.floor(n) : undefined;
  } catch {
    return undefined;
  }
}
