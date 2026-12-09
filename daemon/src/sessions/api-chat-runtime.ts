import { randomUUID } from 'node:crypto';
import type { SessionMessage } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { type ApiTarget, apiHeaders, apiUrl, redactKey } from '../lib/api-presets.ts';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import { assertModelServer } from '../lib/model-server.ts';
import { sse } from '../lib/sse.ts';
import { looksLikeLimit } from './claude-sdk-mapping.ts';
import { chatSystemPrompt, type Runtime, type TurnInput, type TurnSink, type UsageData, withMemory } from './runtime.ts';
import { messageText } from './transfer.ts';

/** A reply that streams longer than this is stuck. */
const TURN_TIMEOUT_MS = 30 * 60_000;

type Block = { type: 'text'; text: string } | { type: 'image'; mediaType: string; data: string };
export interface ChatTurn {
  role: 'user' | 'assistant';
  blocks: Block[];
}

/**
 * The stored history as alternating user/assistant turns: ezAI's own notes and thinking are left out, tool parts become
 * text, images stay images only for a model that takes them. Starts with a user turn and ends with one.
 */
export function chatTurns(history: SessionMessage[], images: boolean, prompt: string): ChatTurn[] {
  const out: ChatTurn[] = [];
  for (const m of history) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const blocks: Block[] = [];
    for (const p of m.parts) {
      if (p.type === 'text') {
        if (p.text) blocks.push({ type: 'text', text: p.text });
      } else if (p.type === 'image') {
        blocks.push(
          images && m.role === 'user' ? { type: 'image', mediaType: p.mediaType, data: p.data } : { type: 'text', text: '[image]' },
        );
      } else if (p.type === 'tool_use' || p.type === 'tool_result') {
        blocks.push({ type: 'text', text: messageText({ ...m, parts: [p] }) });
      }
    }
    if (!blocks.length) continue;
    const prev = out.at(-1);
    if (prev?.role === m.role) prev.blocks.push(...blocks);
    else if (prev || m.role === 'user') out.push({ role: m.role, blocks });
  }
  // a turn that continues after a restart has no new user message in the history
  if (out.at(-1)?.role !== 'user' && prompt) out.push({ role: 'user', blocks: [{ type: 'text', text: prompt }] });
  return out;
}

const textOf = (blocks: Block[]) =>
  blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n\n');
const imagesOf = (blocks: Block[]) => blocks.filter((b) => b.type === 'image');

function anthropicMessages(turns: ChatTurn[]): unknown[] {
  return turns.map((t) => {
    const text = textOf(t.blocks);
    const content = [
      ...imagesOf(t.blocks).map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })),
      ...(text ? [{ type: 'text', text }] : []),
    ];
    return { role: t.role, content };
  });
}

function openaiMessages(turns: ChatTurn[]): unknown[] {
  return turns.map((t) => {
    const text = textOf(t.blocks);
    const images = imagesOf(t.blocks);
    if (!images.length) return { role: t.role, content: text };
    return {
      role: t.role,
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.data}` } })),
      ],
    };
  });
}

/** The provider's own words from an error body, whatever its shape. */
function providerMessage(body: string): { message: string; code: string } {
  try {
    const j: unknown = JSON.parse(body);
    const e = isRecord(j) ? (isRecord(j.error) ? j.error : j) : null;
    if (e) {
      const message = typeof e.message === 'string' ? e.message : body;
      const code = typeof e.code === 'string' ? e.code : typeof e.type === 'string' ? e.type : '';
      return { message, code };
    }
  } catch {}
  return { message: body.slice(0, 500), code: '' };
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Out of credit or rate limited: the turn ends as `limit_reached`, so the user is offered another account. */
const isLimit = (status: number, code: string, message: string) =>
  status === 429 || status === 402 || code === 'insufficient_quota' || code === 'rate_limit_error' || looksLikeLimit(message);

/** What a turn has streamed so far. */
interface Acc {
  id: string;
  text: string;
  thinking: string;
  usage: UsageData;
  limit: string | null;
  /** The reply stopped at the output limit. */
  cutOff: boolean;
}

/** Chat sessions of api profiles: one streaming request per turn, straight to the provider (Anthropic Messages or OpenAI Chat Completions). */
export class ApiChatRuntime implements Runtime {
  private target: (profileId: string, model: string) => Promise<ApiTarget>;
  constructor(target: (profileId: string, model: string) => Promise<ApiTarget>) {
    this.target = target;
  }

  async run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const t = await this.target(input.profileId, input.model);
    await assertModelServer(t.baseUrl, 'the model server');
    const turns = chatTurns(input.history, t.images, input.prompt);
    const system = withMemory(chatSystemPrompt(), input.memory);
    const acc: Acc = {
      id: randomUUID(),
      text: '',
      thinking: '',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      limit: null,
      cutOff: false,
    };
    const fetchSignal = AbortSignal.any([signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]);
    const redact = (s: string) => redactKey(s, t.key);
    const post = (body: unknown) =>
      fetch(apiUrl(t, t.protocol === 'anthropic' ? 'messages' : 'chat/completions'), {
        method: 'POST',
        headers: apiHeaders(t),
        body: JSON.stringify(body),
        redirect: 'error',
        signal: fetchSignal,
      });
    const keep = () => {
      if (acc.text || acc.thinking)
        sink.message(
          [...(acc.thinking ? [{ type: 'thinking' as const, text: acc.thinking }] : []), { type: 'text', text: acc.text }],
          input.model,
          acc.id,
        );
    };

    try {
      let res: Response;
      if (t.protocol === 'anthropic') {
        res = await post({ model: input.model, max_tokens: t.maxTokens, system, messages: anthropicMessages(turns), stream: true });
      } else {
        const body = {
          model: input.model,
          messages: [{ role: 'system', content: system }, ...openaiMessages(turns)],
          stream: true,
          ...(t.thinking === false ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        };
        res = await post({ ...body, stream_options: { include_usage: true } });
        // some OpenAI-compatible servers refuse stream_options; then the turn has no token counts
        if (res.status === 400) {
          const text = await res.text();
          if (!text.includes('stream_options')) res = new Response(text, { status: 400 });
          else res = await post(body);
        }
      }
      if (!res.ok) {
        const { message, code } = providerMessage(await res.text());
        const text = redact(`${res.status} ${message}`);
        if (isLimit(res.status, code, message)) {
          sink.limit(text);
          return;
        }
        // the provider refused what was asked (an unknown model, a bad parameter), or it is down or refuses the key: not a daemon bug
        throw new ProtoErr([400, 404, 422].includes(res.status) ? 'bad_request' : 'unavailable', text);
      }
      if (t.protocol === 'anthropic') await this.anthropic(res, sink, acc);
      else await this.openai(res, sink, acc);
    } catch (e) {
      keep();
      if (signal.aborted) return;
      if (e instanceof ProtoErr) throw new ProtoErr(e.code, redact(e.message));
      if (fetchSignal.aborted) throw new ProtoErr('unavailable', `no complete answer within ${TURN_TIMEOUT_MS / 60_000} minutes`);
      throw new ProtoErr('unavailable', redact(errText(e)));
    }
    keep();
    if (acc.limit !== null) {
      sink.limit(redact(acc.limit));
      return;
    }
    if (!acc.text && !acc.thinking) sink.message([{ type: 'text', text: '' }], input.model, acc.id);
    if (acc.cutOff) sink.cutOff?.();
    sink.usage(acc.usage);
  }

  private async anthropic(res: Response, sink: TurnSink, acc: Acc): Promise<void> {
    for await (const ev of sse(res)) {
      let d: unknown;
      try {
        d = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (!isRecord(d)) continue;
      const type = d.type ?? ev.event;
      if (type === 'message_start' && isRecord(d.message) && isRecord(d.message.usage)) {
        const u = d.message.usage;
        acc.usage.inputTokens = num(u.input_tokens);
        acc.usage.cacheReadTokens = num(u.cache_read_input_tokens);
        acc.usage.cacheWriteTokens = num(u.cache_creation_input_tokens);
      } else if (type === 'content_block_delta' && isRecord(d.delta)) {
        if (d.delta.type === 'text_delta' && typeof d.delta.text === 'string') this.delta(sink, acc, 'text', d.delta.text);
        else if (d.delta.type === 'thinking_delta' && typeof d.delta.thinking === 'string')
          this.delta(sink, acc, 'thinking', d.delta.thinking);
      } else if (type === 'message_delta') {
        if (isRecord(d.delta) && d.delta.stop_reason === 'max_tokens') acc.cutOff = true;
        if (isRecord(d.usage)) {
          acc.usage.outputTokens = num(d.usage.output_tokens);
          if (typeof d.usage.input_tokens === 'number') acc.usage.inputTokens = d.usage.input_tokens;
        }
      } else if (type === 'error') {
        const e = isRecord(d.error) ? d.error : {};
        const message = typeof e.message === 'string' ? e.message : 'the provider reported an error';
        if (e.type === 'rate_limit_error' || looksLikeLimit(message)) {
          acc.limit = message;
          return;
        }
        throw new ProtoErr('unavailable', message);
      }
    }
  }

  private async openai(res: Response, sink: TurnSink, acc: Acc): Promise<void> {
    for await (const ev of sse(res)) {
      if (ev.data.trim() === '[DONE]') return;
      let d: unknown;
      try {
        d = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (!isRecord(d)) continue;
      if (d.error !== undefined) {
        const { message, code } = providerMessage(JSON.stringify(d));
        if (isLimit(0, code, message)) {
          acc.limit = message;
          return;
        }
        throw new ProtoErr('unavailable', message);
      }
      const choice = Array.isArray(d.choices) && isRecord(d.choices[0]) ? d.choices[0] : null;
      if (choice?.finish_reason === 'length') acc.cutOff = true;
      if (choice && isRecord(choice.delta)) {
        const delta = choice.delta;
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === 'string' && reasoning) this.delta(sink, acc, 'thinking', reasoning);
        if (typeof delta.content === 'string' && delta.content) this.delta(sink, acc, 'text', delta.content);
      }
      if (isRecord(d.usage)) {
        const cached = isRecord(d.usage.prompt_tokens_details) ? num(d.usage.prompt_tokens_details.cached_tokens) : 0;
        acc.usage.inputTokens = Math.max(0, num(d.usage.prompt_tokens) - cached);
        acc.usage.cacheReadTokens = cached;
        acc.usage.outputTokens = num(d.usage.completion_tokens);
      }
    }
  }

  private delta(sink: TurnSink, acc: Acc, part: 'text' | 'thinking', text: string): void {
    acc[part] += text;
    sink.delta(acc.id, part, text);
  }
}
