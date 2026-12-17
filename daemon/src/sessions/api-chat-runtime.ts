import { randomUUID } from 'node:crypto';
import type { SessionMessage } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { type ApiTarget, apiHeaders, apiUrl, redactKey } from '../lib/api-presets.ts';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import { assertModelServer } from '../lib/model-server.ts';
import { sse } from '../lib/sse.ts';
import { looksLikeLimit } from './claude-sdk-mapping.ts';
import { estimateTokens, fitTurns, SUMMARY_SYSTEM, sinceCompaction, summaryRequest, summaryTurn } from './compaction.ts';
import {
  autoCompactAt,
  chatSystemPrompt,
  compactCommand,
  type Runtime,
  type TurnInput,
  type TurnSink,
  type UsageData,
  withMemory,
} from './runtime.ts';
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
 * text, images stay images only for a model that takes them. Starts with a user turn and ends with one. After a compaction
 * the summary stands in for everything before it.
 */
export function chatTurns(history: SessionMessage[], images: boolean, prompt: string): ChatTurn[] {
  const out: ChatTurn[] = [];
  const { summary, messages } = sinceCompaction(history);
  if (summary) out.push({ role: 'user', blocks: [{ type: 'text', text: summaryTurn(summary) }] });
  for (const m of messages) {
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

/** What a summary request may fill of the window: room is left for the summary itself. */
const SUMMARY_INPUT_SHARE = 0.75;

const turnTokens = (t: ChatTurn) => estimateTokens(textOf(t.blocks));
const historyTokens = (history: SessionMessage[]) => chatTurns(history, false, '').reduce((n, t) => n + turnTokens(t), 0);
const newAcc = (): Acc => ({
  id: randomUUID(),
  text: '',
  thinking: '',
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  limit: null,
  cutOff: false,
});
/** The context a request filled: what went in and what came out. */
const filled = (u: UsageData) => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens;

type Delta = (part: 'text' | 'thinking', text: string) => void;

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
    const redact = (s: string) => redactKey(s, t.key);
    const command = compactCommand(input.prompt);
    if (command) {
      await this.compact(input, t, sink, signal, input.history, { auto: false, instructions: command.instructions });
      return;
    }
    const at = autoCompactAt(input.compact);
    let history = input.history;
    // already past the threshold before this turn (the setting was just switched on, or a compaction after the last reply failed)
    if (at !== undefined && Math.max(input.compact?.used ?? 0, historyTokens(history)) >= at) {
      const compacted = await this.compact(input, t, sink, signal, history, { auto: true, instructions: '' });
      if (!compacted) return;
      // the summary includes the request this turn answers; it is sent once more, as the turn's own
      const last = history.at(-1);
      history = [compacted, ...(last?.role === 'user' ? [last] : [])];
    }
    const turns = chatTurns(history, t.images, input.prompt);
    const system = withMemory(chatSystemPrompt(), input.memory);
    const acc = newAcc();
    const keep = () => {
      if (acc.text || acc.thinking)
        sink.message(
          [...(acc.thinking ? [{ type: 'thinking' as const, text: acc.thinking }] : []), { type: 'text', text: acc.text }],
          input.model,
          acc.id,
        );
    };
    try {
      await this.request(input, t, system, turns, signal, (part, text) => sink.delta(acc.id, part, text), acc);
    } catch (e) {
      keep();
      throw e;
    }
    keep();
    if (signal.aborted) return;
    if (acc.limit !== null) {
      sink.limit(redact(acc.limit));
      return;
    }
    if (!acc.text && !acc.thinking) sink.message([{ type: 'text', text: '' }], input.model, acc.id);
    if (acc.cutOff) sink.cutOff?.();
    const window = input.compact?.window;
    const used = filled(acc.usage) || turns.reduce((n, x) => n + turnTokens(x), 0) + estimateTokens(acc.text);
    sink.usage({ ...acc.usage, ...(window ? { context: { used, window } } : {}) });
    // compacted after the reply that passed the threshold, so the next message starts with room
    if (at !== undefined && used >= at) {
      const reply: SessionMessage = { id: acc.id, role: 'assistant', parts: [{ type: 'text', text: acc.text }], createdAt: '' };
      try {
        await this.compact(input, t, sink, signal, [...history, reply], { auto: true, instructions: '' });
      } catch {
        // the reply stands; the next turn tries again before it is sent
      }
    }
  }

  /**
   * Asks the model for a summary of `history` and records it. Answers the system message that now stands for the history,
   * or null when the turn was stopped meanwhile.
   */
  private async compact(
    input: TurnInput,
    t: ApiTarget,
    sink: TurnSink,
    signal: AbortSignal,
    history: SessionMessage[],
    how: { auto: boolean; instructions: string },
  ): Promise<SessionMessage | null> {
    const window = input.compact?.window;
    const turns = fitTurns(chatTurns(history, false, ''), turnTokens, window ? Math.floor(window * SUMMARY_INPUT_SHARE) : undefined);
    const ask: Block = { type: 'text', text: summaryRequest(how.instructions) };
    const last = turns.at(-1);
    if (last?.role === 'user') last.blocks.push(ask);
    else turns.push({ role: 'user', blocks: [ask] });
    if (turns.length === 1 && !last) throw new ProtoErr('bad_request', 'there is nothing to compact yet');
    const tokensBefore = turns.reduce((n, x) => n + turnTokens(x), 0);
    sink.compacting?.();
    const acc = await this.request(input, t, SUMMARY_SYSTEM, turns, signal, () => {});
    if (signal.aborted) return null;
    if (acc.limit !== null) throw new ProtoErr('unavailable', redactKey(acc.limit, t.key));
    const summary = acc.text.trim();
    if (!summary) throw new ProtoErr('unavailable', 'the model returned no summary to compact the conversation with');
    sink.usage(acc.usage);
    sink.compacted?.({ auto: how.auto, summary, tokensBefore });
    return { id: randomUUID(), role: 'system', parts: [{ type: 'compaction', auto: how.auto, summary }], createdAt: '' };
  }

  /** One streaming request; what streams goes to `onDelta` and into the answer. Throws a (redacted) ProtoErr when it fails. */
  private async request(
    input: TurnInput,
    t: ApiTarget,
    system: string,
    turns: ChatTurn[],
    signal: AbortSignal,
    onDelta: Delta,
    acc: Acc = newAcc(),
  ): Promise<Acc> {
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
    const delta: Delta = (part, text) => {
      acc[part] += text;
      onDelta(part, text);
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
          acc.limit = text;
          return acc;
        }
        // the provider refused what was asked (an unknown model, a bad parameter), or it is down or refuses the key: not a daemon bug
        throw new ProtoErr([400, 404, 422].includes(res.status) ? 'bad_request' : 'unavailable', text);
      }
      if (t.protocol === 'anthropic') await this.anthropic(res, delta, acc);
      else await this.openai(res, delta, acc);
    } catch (e) {
      if (signal.aborted) return acc;
      if (e instanceof ProtoErr) throw new ProtoErr(e.code, redact(e.message));
      if (fetchSignal.aborted) throw new ProtoErr('unavailable', `no complete answer within ${TURN_TIMEOUT_MS / 60_000} minutes`);
      throw new ProtoErr('unavailable', redact(errText(e)));
    }
    return acc;
  }

  private async anthropic(res: Response, delta: Delta, acc: Acc): Promise<void> {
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
        if (d.delta.type === 'text_delta' && typeof d.delta.text === 'string') delta('text', d.delta.text);
        else if (d.delta.type === 'thinking_delta' && typeof d.delta.thinking === 'string') delta('thinking', d.delta.thinking);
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

  private async openai(res: Response, delta: Delta, acc: Acc): Promise<void> {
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
        const chunk = choice.delta;
        const reasoning = chunk.reasoning_content ?? chunk.reasoning;
        if (typeof reasoning === 'string' && reasoning) delta('thinking', reasoning);
        if (typeof chunk.content === 'string' && chunk.content) delta('text', chunk.content);
      }
      if (isRecord(d.usage)) {
        const cached = isRecord(d.usage.prompt_tokens_details) ? num(d.usage.prompt_tokens_details.cached_tokens) : 0;
        acc.usage.inputTokens = Math.max(0, num(d.usage.prompt_tokens) - cached);
        acc.usage.cacheReadTokens = cached;
        acc.usage.outputTokens = num(d.usage.completion_tokens);
      }
    }
  }
}
