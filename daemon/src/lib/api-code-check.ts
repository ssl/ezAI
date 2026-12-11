// Which code engine an OpenAI-compatible server can carry. Servers that copy OpenAI's API (vLLM, llama.cpp, LM Studio, gateways)
// differ in what they copy: Codex needs the Responses API and sends its instructions as a developer message, which some refuse
// (vLLM 0.19: "Unexpected message role"); Claude Code needs the Anthropic Messages API. Both are asked one small question.
import type { ApiCodeCheck, ApiProtocol } from '../../../protocol/index.ts';
import { type ApiAuth, apiHeaders, normalizeBaseUrl, redactKey } from './api-presets.ts';
import { errText } from './errors.ts';
import { isRecord, num, str } from './guards.ts';
import { assertModelServer } from './model-server.ts';

/** A local server may have to load the model first. */
const TIMEOUT_MS = 60_000;
/** OpenAI's smallest `max_output_tokens`. */
const RESPONSES_TOKENS = 16;

export interface CodeCheckTarget {
  /** The server's OpenAI base URL, ending in /v1 for most. */
  baseUrl: string;
  key: string | null;
  /** How the key goes on the Anthropic side. */
  auth: ApiAuth;
  /** The engine the preset uses when both work. */
  prefer: ApiProtocol;
}

type Answer = { ok: true } | { ok: false; status: number; message: string };

function messageOf(text: string): string {
  try {
    const o: unknown = JSON.parse(text);
    if (isRecord(o)) {
      const msg = isRecord(o.error) ? str(o.error.message) : (str(o.error) ?? str(o.message) ?? str(o.detail));
      if (msg) return msg;
    }
  } catch {}
  return text.trim();
}

/** `valid` tells a real answer from a page any route gets, such as a web app's. */
async function post(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  key: string | null,
  valid: (o: Record<string, unknown>) => boolean,
): Promise<Answer> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let res: Response;
  try {
    // a redirect could carry the key to another host
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: timeout });
  } catch (e) {
    const why = timeout.aborted ? 'no answer in time' : errText(isRecord(e) && e.cause ? e.cause : e);
    return { ok: false, status: 0, message: redactKey(why, key) };
  }
  const text = await res.text().catch(() => '');
  if (res.ok) {
    let o: unknown;
    try {
      o = JSON.parse(text);
    } catch {}
    return isRecord(o) && valid(o) ? { ok: true } : { ok: false, status: res.status, message: 'not the API: the answer has another shape' };
  }
  return { ok: false, status: res.status, message: redactKey(messageOf(text).slice(0, 200), key) };
}

/** Codex's first request in small: its instructions as a developer message on /responses. */
async function responses(t: CodeCheckTarget, model: string): Promise<Answer> {
  const message = (role: string, text: string) => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
  return post(
    `${t.baseUrl}/responses`,
    apiHeaders({ protocol: 'openai', baseUrl: t.baseUrl, key: t.key, auth: 'bearer', images: false, maxTokens: 1 }),
    {
      model,
      input: [message('developer', 'Answer in one word.'), message('user', 'Ready?')],
      max_output_tokens: RESPONSES_TOKENS,
      store: false,
    },
    t.key,
    (o) => Array.isArray(o.output),
  );
}

/** Counting tokens needs no inference; a server without that route still gets one token of reply asked. */
async function messages(t: CodeCheckTarget, base: string, model: string): Promise<Answer> {
  const headers = apiHeaders({ protocol: 'anthropic', baseUrl: base, key: t.key, auth: t.auth, images: false, maxTokens: 1 });
  const ask = [{ role: 'user', content: 'Ready?' }];
  const count = await post(
    `${base}/v1/messages/count_tokens`,
    headers,
    { model, messages: ask },
    t.key,
    (o) => num(o.input_tokens) !== undefined,
  );
  if (count.ok || (count.status !== 404 && count.status !== 405 && count.status !== 501)) return count;
  return post(`${base}/v1/messages`, headers, { model, max_tokens: 1, messages: ask }, t.key, (o) => Array.isArray(o.content));
}

const said = (name: string, a: Answer): string =>
  a.ok ? '' : `${name}: ${a.status ? `${a.status} ` : ''}${a.message || 'no reason given'}`;

/** Asks both APIs about `model`; the preferred engine wins when both answer. */
export async function checkCode(t: CodeCheckTarget, model: string): Promise<ApiCodeCheck> {
  await assertModelServer(t.baseUrl, 'the model server');
  const anthropicBase = normalizeBaseUrl('anthropic', t.baseUrl, false);
  const [r, m] = await Promise.all([responses(t, model), messages(t, anthropicBase, model)]);
  const order: ApiProtocol[] = t.prefer === 'anthropic' ? ['anthropic', 'openai'] : ['openai', 'anthropic'];
  const works = { openai: r.ok, anthropic: m.ok };
  const pick = order.find((p) => works[p]) ?? null;
  const detail = [pick !== 'openai' ? said('Responses', r) : '', pick !== 'anthropic' ? said('Messages', m) : '']
    .filter(Boolean)
    .join('; ');
  return {
    codeProtocol: pick,
    ...(pick ? { codeBaseUrl: pick === 'anthropic' ? anthropicBase : t.baseUrl } : {}),
    responses: r.ok,
    messages: m.ok,
    ...(detail ? { detail } : {}),
  };
}
