// The API providers an account can be added for. A profile copies what decides its engine at creation, so this table may change.
import { isIP } from 'node:net';
import type { ApiPreset, ApiPresetId, ApiProtocol, ApiSettings, CodexWireApi } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';

export type ApiAuth = 'x-api-key' | 'bearer';

export interface ApiPresetDef extends ApiPreset {
  /** How the key is sent on the Anthropic protocol; OpenAI is always bearer. */
  auth: ApiAuth;
  /** Whether a model takes images when its /models entry says nothing. */
  images: boolean;
  /** Anthropic `max_tokens` when the model's output limit is unknown. */
  maxTokens: number;
}

const MAX_TOKENS = 8192;
/** A reply this long is rare; above it the input room a large cap takes is not worth it. */
const MAX_TOKENS_CEILING = 64_000;

/** Anthropic `max_tokens` for a model whose list entry reports its output limit, else the preset's. */
export const outputCap = (maxOutput: number | undefined, fallback: number): number =>
  maxOutput !== undefined && maxOutput > 0 ? Math.min(Math.floor(maxOutput), MAX_TOKENS_CEILING) : fallback;

const openai = (
  id: ApiPresetId,
  name: string,
  baseUrl: string,
  o: Partial<ApiPresetDef> & Pick<ApiPresetDef, 'docs' | 'images'>,
): ApiPresetDef => {
  const def: ApiPresetDef = {
    id,
    name,
    protocol: 'openai',
    baseUrl,
    codeProtocol: 'openai',
    codeBaseUrl: baseUrl,
    needsKey: true,
    local: false,
    thinkingSwitch: false,
    codeChoice: false,
    auth: 'bearer',
    maxTokens: MAX_TOKENS,
    ...o,
  };
  if (def.codeProtocol === 'openai') def.wireApi ??= 'responses';
  return def;
};

export const API_PRESETS: readonly ApiPresetDef[] = [
  {
    id: 'anthropic',
    name: 'Anthropic API',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    codeProtocol: 'anthropic',
    codeBaseUrl: 'https://api.anthropic.com',
    needsKey: true,
    local: false,
    thinkingSwitch: false,
    codeChoice: false,
    docs: 'https://docs.claude.com/en/api/overview',
    auth: 'x-api-key',
    images: true,
    maxTokens: MAX_TOKENS,
  },
  openai('openai', 'OpenAI API', 'https://api.openai.com/v1', { docs: 'https://platform.openai.com/docs/api-reference', images: true }),
  // chat over Chat Completions (richest model facts), code through Claude Code on the provider's Anthropic endpoint
  openai('openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', {
    codeProtocol: 'anthropic',
    codeBaseUrl: 'https://openrouter.ai/api',
    docs: 'https://openrouter.ai/docs',
    images: false,
  }),
  openai('deepseek', 'DeepSeek', 'https://api.deepseek.com/v1', {
    codeProtocol: 'anthropic',
    codeBaseUrl: 'https://api.deepseek.com/anthropic',
    docs: 'https://api-docs.deepseek.com',
    images: false,
  }),
  openai('groq', 'Groq', 'https://api.groq.com/openai/v1', { docs: 'https://console.groq.com/docs', images: false }),
  openai('mistral', 'Mistral', 'https://api.mistral.ai/v1', { wireApi: 'chat', docs: 'https://docs.mistral.ai', images: false }),
  openai('xai', 'xAI', 'https://api.x.ai/v1', { docs: 'https://docs.x.ai', images: true }),
  openai('gemini', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', {
    wireApi: 'chat',
    docs: 'https://ai.google.dev/gemini-api/docs/openai',
    images: true,
  }),
  openai('together', 'Together', 'https://api.together.xyz/v1', { wireApi: 'chat', docs: 'https://docs.together.ai', images: false }),
  openai('lmstudio', 'LM Studio', 'http://127.0.0.1:1234/v1', {
    needsKey: false,
    local: true,
    codeChoice: true,
    docs: 'https://lmstudio.ai/docs/app/api',
    images: false,
  }),
  openai('vllm', 'vLLM / llama.cpp', 'http://127.0.0.1:8000/v1', {
    needsKey: false,
    local: true,
    thinkingSwitch: true,
    codeChoice: true,
    docs: 'https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html',
    images: false,
  }),
  // protocol, base URL and wire API come from the user; the key is optional
  openai('custom', 'Custom', '', { needsKey: false, thinkingSwitch: true, codeChoice: true, auth: 'x-api-key', docs: '', images: false }),
];

/** Whether thinking can be switched off for chat: the server takes `chat_template_kwargs`, which only Chat Completions carries. */
export function hasThinkingSwitch(preset: ApiPresetId, protocol: ApiProtocol): boolean {
  return presetOf(preset).thinkingSwitch && protocol === 'openai';
}

/**
 * Whether the code engine is the user's (or the test's) to pick: servers that copy OpenAI's API differ in which of Responses and
 * Anthropic Messages they offer. Only from an OpenAI-style base URL, from which the Anthropic one is found by dropping '/v1'.
 */
export function hasCodeChoice(preset: ApiPresetId, protocol: ApiProtocol): boolean {
  return presetOf(preset).codeChoice && protocol === 'openai';
}

export function presetOf(id: ApiPresetId): ApiPresetDef {
  const def = API_PRESETS.find((p) => p.id === id);
  if (!def) throw new ProtoErr('bad_request', `unknown API provider ${id}`);
  return def;
}

/** What a client sees of a preset. */
export function publicPreset(def: ApiPresetDef): ApiPreset {
  const { auth: _auth, images: _images, maxTokens: _maxTokens, ...pub } = def;
  return pub;
}

function privateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const v = isIP(host);
  if (v === 4) {
    const [a = 0, b = 0] = host.split('.').map(Number);
    // 100.64/10 is carrier-grade NAT, which Tailscale uses for its addresses
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (v === 6) {
    if (host === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)?.[1];
    if (mapped) return privateHost(mapped);
    return /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
  }
  return false;
}

/** Trims, drops a trailing '/', for anthropic drops a trailing '/v1'; rejects non-http(s) and, when a key is sent, http:// to a non-loopback/non-private host. */
export function normalizeBaseUrl(protocol: ApiProtocol, url: string, withKey: boolean): string {
  const u = URL.parse(url.trim());
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:'))
    throw new ProtoErr('bad_request', 'the base URL must start with http:// or https://');
  if (u.username || u.password) throw new ProtoErr('bad_request', 'the base URL must not hold a user name or password');
  if (u.search || u.hash) throw new ProtoErr('bad_request', 'the base URL must not have a query or fragment');
  if (withKey && u.protocol === 'http:' && !privateHost(u.hostname))
    throw new ProtoErr('bad_request', 'an API key is only sent over https, or over http to this computer or a private network');
  let path = u.pathname.replace(/\/+$/, '');
  if (protocol === 'anthropic') path = path.replace(/\/v1$/, '');
  return `${u.origin}${path}`;
}

export interface ApiTarget {
  protocol: ApiProtocol;
  baseUrl: string;
  key: string | null;
  auth: ApiAuth;
  images: boolean;
  maxTokens: number;
  /** false: ask the server's chat template for no thinking. */
  thinking?: boolean;
}

/** openai: `${base}/${path}`; anthropic: `${base}/v1/${path}` */
export function apiUrl(t: Pick<ApiTarget, 'protocol' | 'baseUrl'>, path: 'models' | 'messages' | 'chat/completions'): string {
  return t.protocol === 'anthropic' ? `${t.baseUrl}/v1/${path}` : `${t.baseUrl}/${path}`;
}

/** content-type json; x-api-key + anthropic-version: 2023-06-01, or Authorization: Bearer; no credential when key is null */
export function apiHeaders(t: ApiTarget): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' };
  if (t.protocol === 'anthropic') h['anthropic-version'] = '2023-06-01';
  if (t.key === null) return h;
  if (t.protocol === 'anthropic' && t.auth === 'x-api-key') h['x-api-key'] = t.key;
  else h.authorization = `Bearer ${t.key}`;
  return h;
}

const MIN_FRAGMENT = 8;

/** Replaces the key, and any piece of it of 8 or more characters (a provider may echo part of it), with '…'. */
export function redactKey(text: string, key: string | null): string {
  if (!key) return text;
  if (key.length < MIN_FRAGMENT) return text.replaceAll(key, '…');
  const starts = new Set<string>();
  for (let i = 0; i + MIN_FRAGMENT <= key.length; i++) starts.add(key.slice(i, i + MIN_FRAGMENT));
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (!starts.has(text.slice(i, i + MIN_FRAGMENT))) {
      out += text[i++];
      continue;
    }
    let j = i + MIN_FRAGMENT;
    while (j < text.length && key.includes(text.slice(i, j + 1))) j++;
    out += '…';
    i = j;
  }
  return out;
}

export interface ApiInput {
  preset: ApiPresetId;
  protocol?: ApiProtocol;
  baseUrl?: string;
  codeBaseUrl?: string;
  wireApi?: CodexWireApi;
  /** Only where `hasCodeChoice`: the engine of code sessions, or 'none' when the server offers neither API. */
  codeProtocol?: ApiProtocol | 'none';
}

/** The profile fields for a preset and what the user changed; protocol is the user's only for custom. */
export function resolveApiSettings(input: ApiInput, withKey: boolean): Omit<ApiSettings, 'models' | 'keyStored'> {
  const def = presetOf(input.preset);
  const custom = def.id === 'custom';
  const protocol = custom ? input.protocol : def.protocol;
  if (!protocol) throw new ProtoErr('bad_request', 'pick a protocol: Anthropic-compatible or OpenAI-compatible');
  const rawBase = input.baseUrl ?? def.baseUrl;
  if (!rawBase.trim()) throw new ProtoErr('bad_request', 'a base URL is required');
  const baseUrl = normalizeBaseUrl(protocol, rawBase, withKey);
  if (input.codeProtocol !== undefined && !hasCodeChoice(def.id, protocol))
    throw new ProtoErr('bad_request', 'the engine of code sessions can only be picked for a local or custom OpenAI-compatible server');
  const picked = input.codeProtocol === 'none' ? undefined : input.codeProtocol;
  const codeProtocol = picked ?? (custom ? protocol : def.codeProtocol);
  // the same server: its Anthropic address is the OpenAI one without '/v1', which normalizeBaseUrl drops
  const sameServer = def.codeBaseUrl === def.baseUrl || picked !== undefined;
  const codeBaseUrl = normalizeBaseUrl(codeProtocol, input.codeBaseUrl ?? (sameServer ? baseUrl : def.codeBaseUrl), withKey);
  return {
    preset: def.id,
    protocol,
    baseUrl,
    codeProtocol,
    codeBaseUrl,
    ...(codeProtocol === 'openai' ? { wireApi: input.wireApi ?? def.wireApi ?? 'responses' } : {}),
    ...(input.codeProtocol === 'none' ? { code: false as const } : {}),
  };
}
