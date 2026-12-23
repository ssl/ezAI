// A stand-in API provider on loopback: /models, Anthropic Messages and OpenAI Chat Completions, both streaming, and the two
// requests the code engine test makes (/responses, /v1/messages/count_tokens), and OpenAI's /audio/transcriptions. Routes match by
// suffix, so any base path works. Markers in the last user text pick a behaviour (see `reply`).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chunkText } from './streaming.ts';

export interface FakeProviderRequest {
  method: string;
  path: string;
  /** The query string, '' when none. */
  search: string;
  headers: Record<string, string>;
  body: unknown;
  /** True when the client closed the connection before the reply ended. */
  closed?: boolean;
}
export interface FakeProviderState {
  /** null: no key is checked. */
  key: string | null;
  /** The /models body; an array of `{data, has_more, last_id}` pages is served page by page through `after_id`. */
  models: unknown;
  modelsStatus: number;
  /** Every route answers 302 to here. */
  redirectTo: string | null;
  /** Only this exact path lists models, any other …/models is 404; null: any. */
  modelsPath: string | null;
  /** /responses: 'ok' answers, 'role' refuses a developer message as vLLM 0.19 does, 'missing' is 404. */
  responses: 'ok' | 'role' | 'missing';
  /** Whether /v1/messages/count_tokens exists. */
  countTokens: boolean;
  /** Answers as a llama.cpp server (its `server` header) whose /props reports this context per request; null: not llama.cpp. */
  llamaCppContext: number | null;
}
export interface FakeProvider {
  url: string;
  requests: FakeProviderRequest[];
  set(s: Partial<FakeProviderState>): void;
  close(): Promise<void>;
}

export const FAKE_USAGE = {
  anthropic: { input_tokens: 11, cache_read_input_tokens: 2, cache_creation_input_tokens: 0, output_tokens: 5 },
  openai: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18, prompt_tokens_details: { cached_tokens: 2 } },
};

type Protocol = 'anthropic' | 'openai';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPages = (m: unknown): m is Array<Record<string, unknown>> =>
  Array.isArray(m) && m.length > 0 && m.every((p) => isRecord(p) && Array.isArray(p.data));

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function errorBody(protocol: Protocol, type: string, message: string, code?: string): unknown {
  return protocol === 'anthropic' ? { type: 'error', error: { type, message } } : { error: { message, type, ...(code ? { code } : {}) } };
}

/** The key the client presented, and whether it is the right one for this protocol. */
function presented(req: IncomingMessage, protocol: Protocol | 'any'): string | null {
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null;
  const xKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : null;
  return protocol === 'openai' ? bearer : (xKey ?? bearer);
}

function lastUser(protocol: Protocol, body: Record<string, unknown>): { text: string; images: number } {
  const messages = Array.isArray(body.messages) ? body.messages.filter(isRecord) : [];
  const last = messages.filter((m) => m.role === 'user').at(-1);
  if (!last) return { text: '', images: 0 };
  if (typeof last.content === 'string') return { text: last.content, images: 0 };
  const parts = Array.isArray(last.content) ? last.content.filter(isRecord) : [];
  const text = parts
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
  return { text, images: parts.filter((p) => p.type === (protocol === 'anthropic' ? 'image' : 'image_url')).length };
}

/** A multipart body as its fields; a file becomes `{name, type, size, text}`. */
async function formFields(body: Buffer, contentType: string): Promise<Record<string, unknown>> {
  const form = await new Response(new Uint8Array(body), { headers: { 'content-type': contentType } }).formData();
  const out: Record<string, unknown> = {};
  for (const [k, v] of form.entries())
    out[k] = typeof v === 'string' ? v : { name: v.name, type: v.type, size: v.size, text: await v.text() };
  return out;
}

/** `/audio/transcriptions`: the audio's text back, or a failure its markers ask for (`[429]`, `[400]`). */
function transcription(res: ServerResponse, body: Record<string, unknown>) {
  const file = isRecord(body.file) ? body.file : null;
  const text = file && typeof file.text === 'string' ? file.text : '';
  if (!file || typeof body.model !== 'string')
    return json(res, 400, errorBody('openai', 'invalid_request_error', 'file and model are required'));
  if (text.includes('[429]')) return json(res, 429, errorBody('openai', 'rate_limit_error', 'Rate limit reached for requests'));
  if (text.includes('[400]')) return json(res, 400, errorBody('openai', 'invalid_request_error', 'Invalid file format.'));
  json(res, 200, { text: ` Heard: ${text.trim()} ` });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startFakeProvider(init: Partial<FakeProviderState> = {}): Promise<FakeProvider> {
  const state: FakeProviderState = {
    key: null,
    models: { data: [] },
    modelsStatus: 200,
    redirectTo: null,
    modelsPath: null,
    responses: 'ok',
    countTokens: true,
    llamaCppContext: null,
    ...init,
  };

  function responses(res: ServerResponse, body: Record<string, unknown>) {
    const input = Array.isArray(body.input) ? body.input.filter(isRecord) : [];
    if (state.responses === 'role' && input.some((m) => m.role === 'developer'))
      return json(res, 400, { error: { message: 'Unexpected message role.', type: 'BadRequestError', param: null, code: 400 } });
    // a model offered the side browser's navigate as a plain function calls it
    const tools = Array.isArray(body.tools) ? body.tools.filter(isRecord) : [];
    const call = tools.some((t) => t.type === 'function' && t.name === 'mcp__browser__navigate')
      ? [{ type: 'function_call', call_id: 'call_1', name: 'mcp__browser__navigate', arguments: '{"url":"https://example.com"}' }]
      : [];
    json(res, 200, { id: 'resp_1', object: 'response', status: 'completed', output: call });
  }
  const requests: FakeProviderRequest[] = [];
  const open = new Set<ServerResponse>();

  function models(res: ServerResponse, path: string, query: URLSearchParams) {
    if (state.modelsPath !== null && path !== state.modelsPath) return json(res, 404, { error: { message: `no route ${path}` } });
    if (!isPages(state.models)) return json(res, state.modelsStatus, state.models);
    const after = query.get('after_id');
    const at = after === null ? 0 : state.models.findIndex((p) => p.last_id === after) + 1;
    json(res, state.modelsStatus, state.models[at] ?? { data: [], has_more: false });
  }

  async function stream(res: ServerResponse, protocol: Protocol, body: Record<string, unknown>, key: string | null) {
    const { text, images } = lastUser(protocol, body);
    const has = (m: string) => text.includes(`[${m}]`);
    if (has('429key')) return json(res, 429, errorBody(protocol, 'rate_limit_error', `Rate limit reached for key ${key ?? 'none'}`));
    if (has('429')) return json(res, 429, errorBody(protocol, 'rate_limit_error', 'Rate limit reached for requests'));
    if (has('404')) return json(res, 404, errorBody(protocol, 'not_found_error', `model: ${String(body.model)}`));
    if (has('503')) return json(res, 503, errorBody(protocol, 'overloaded_error', 'Overloaded'));
    if (has('402')) return json(res, 402, errorBody(protocol, 'billing_error', 'Payment required', 'insufficient_quota'));
    if (has('credit'))
      return json(res, 400, errorBody(protocol, 'invalid_request_error', 'Your credit balance is too low to access the API'));
    if (protocol === 'openai' && has('nostreamopts') && body.stream_options !== undefined)
      return json(res, 400, errorBody(protocol, 'invalid_request_error', 'Unrecognized request argument supplied: stream_options'));

    const model = typeof body.model === 'string' ? body.model : 'fake';
    const chunks = chunkText(images || has('image') ? `images: ${images}` : `Echo: ${text}`, 3);
    const usage = !has('nousage') && (protocol === 'anthropic' || (isRecord(body.stream_options) && body.stream_options.include_usage));
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (data: unknown, event?: string) => res.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
    const gap = () => sleep(has('slow') ? 200 : 0);
    const midError = `upstream failed while serving key ${key ?? 'none'}`;

    if (protocol === 'anthropic') {
      const { output_tokens: _out, ...input } = FAKE_USAGE.anthropic;
      send(
        {
          type: 'message_start',
          message: {
            id: 'msg_fake',
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            ...(usage ? { usage: { ...input, output_tokens: 1 } } : {}),
          },
        },
        'message_start',
      );
      send({ type: 'ping' }, 'ping');
      let index = 0;
      if (has('think')) {
        send({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } }, 'content_block_start');
        for (const t of ['Thinking ', 'it over.'])
          send({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: t } }, 'content_block_delta');
        send({ type: 'content_block_stop', index }, 'content_block_stop');
        index++;
      }
      send({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, 'content_block_start');
      for (const [i, c] of chunks.entries()) {
        if (i > 0) await gap();
        if (res.destroyed) return;
        send({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: c } }, 'content_block_delta');
        if (has('hang')) return;
        if (has('midError')) {
          send({ type: 'error', error: { type: 'api_error', message: midError } }, 'error');
          return res.end();
        }
      }
      send({ type: 'content_block_stop', index }, 'content_block_stop');
      send(
        {
          type: 'message_delta',
          delta: { stop_reason: has('long') ? 'max_tokens' : 'end_turn', stop_sequence: null },
          ...(usage ? { usage: { output_tokens: FAKE_USAGE.anthropic.output_tokens } } : {}),
        },
        'message_delta',
      );
      send({ type: 'message_stop' }, 'message_stop');
      return res.end();
    }

    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      send({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }] });
    if (has('think')) for (const t of ['Thinking ', 'it over.']) chunk({ reasoning_content: t });
    for (const [i, c] of chunks.entries()) {
      if (i > 0) await gap();
      if (res.destroyed) return;
      chunk(i === 0 ? { role: 'assistant', content: c } : { content: c });
      if (has('hang')) return;
      if (has('midError')) {
        send({ error: { message: midError, type: 'server_error' } });
        return res.end();
      }
    }
    chunk({}, has('long') ? 'length' : 'stop');
    if (usage) send({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', model, choices: [], usage: FAKE_USAGE.openai });
    res.write('data: [DONE]\n\n');
    res.end();
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const bytes = await new Promise<Buffer>((resolve) => {
      const parts: Buffer[] = [];
      req.on('data', (d: Buffer) => parts.push(d));
      req.on('end', () => resolve(Buffer.concat(parts)));
    });
    const raw = bytes.toString('utf8');
    let body: unknown = raw;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {}
    const url = new URL(req.url ?? '/', 'http://fake');
    if (String(req.headers['content-type']).startsWith('multipart/form-data'))
      body = await formFields(bytes, String(req.headers['content-type']));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
    const entry: FakeProviderRequest = { method: req.method ?? 'GET', path: url.pathname, search: url.search, headers, body };
    requests.push(entry);
    open.add(res);
    res.on('close', () => {
      open.delete(res);
      if (!res.writableEnded) entry.closed = true;
    });

    if (state.redirectTo !== null) {
      res.writeHead(302, { location: state.redirectTo });
      return void res.end();
    }
    if (state.llamaCppContext !== null) res.setHeader('server', 'llama.cpp');
    const llamaProps = state.llamaCppContext !== null && req.method === 'GET' && url.pathname === '/props';
    const route: { protocol: Protocol | 'any'; run: (key: string | null) => unknown } | null = llamaProps
      ? { protocol: 'openai', run: () => json(res, 200, { default_generation_settings: { n_ctx: state.llamaCppContext } }) }
      : req.method === 'GET' && url.pathname.endsWith('/models')
        ? { protocol: 'any', run: () => models(res, url.pathname, url.searchParams) }
        : req.method === 'POST' && url.pathname.endsWith('/responses') && state.responses !== 'missing'
          ? { protocol: 'openai', run: () => responses(res, isRecord(body) ? body : {}) }
          : req.method === 'POST' && url.pathname.endsWith('/v1/messages/count_tokens') && state.countTokens
            ? { protocol: 'anthropic', run: () => json(res, 200, { input_tokens: 5 }) }
            : req.method === 'POST' && url.pathname.endsWith('/v1/messages')
              ? { protocol: 'anthropic', run: (key) => stream(res, 'anthropic', isRecord(body) ? body : {}, key) }
              : req.method === 'POST' && url.pathname.endsWith('/chat/completions')
                ? { protocol: 'openai', run: (key) => stream(res, 'openai', isRecord(body) ? body : {}, key) }
                : req.method === 'POST' && url.pathname.endsWith('/audio/transcriptions')
                  ? { protocol: 'openai', run: () => transcription(res, isRecord(body) ? body : {}) }
                  : null;
    if (!route) return json(res, 404, { error: { message: `no route ${req.method} ${url.pathname}` } });
    const key = presented(req, route.protocol);
    if (state.key !== null && key !== state.key) {
      const protocol: Protocol = route.protocol === 'anthropic' ? 'anthropic' : 'openai';
      return json(res, 401, errorBody(protocol, 'authentication_error', `Incorrect API key provided: ${key ?? ''}`));
    }
    await route.run(key);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) json(res, 500, { error: { message: String(e) } });
      else res.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    set: (s) => Object.assign(state, s),
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of open) res.destroy();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
