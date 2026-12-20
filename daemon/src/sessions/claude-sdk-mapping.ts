// Mapping between the Claude Agent SDK's shapes and the protocol's, without process state.
import type { Options, SDKMessage, SDKUserMessage, PermissionMode as SdkPermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { AgentTaskStatus, ImageData, MessagePart, PermissionMode } from '../../../protocol/index.ts';
import { isRecord } from '../lib/guards.ts';
import type { TurnInput } from './runtime.ts';

type UserContent = SDKUserMessage['message']['content'];
type ImageBlock = Extract<Exclude<UserContent, string>[number], { type: 'image' }>;
type ImageMediaType = Extract<ImageBlock['source'], { type: 'base64' }>['media_type'];
/** The token counts contextOf reads (a subset of the API's usage object). */
interface ContextUsage {
  input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export const MODE_MAP: Record<PermissionMode, SdkPermissionMode> = {
  ask: 'default',
  'accept-edits': 'acceptEdits',
  plan: 'plan',
  bypass: 'bypassPermissions',
};

export const TASK_STATUS: Record<string, AgentTaskStatus> = {
  pending: 'pending',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  killed: 'stopped',
  stopped: 'stopped',
  paused: 'paused',
};

const LIMIT_RE =
  /usage limit|hit your limit|limit reached|rate limit|out of (extra )?usage|credit balance|insufficient (credits|balance|quota)|payment required/i;
export function looksLikeLimit(text: string | undefined | null): boolean {
  return !!text && LIMIT_RE.test(text);
}

/** Image blocks of a tool result (screenshots, a Read of a png). */
function imagesOf(c: unknown): ImageData[] {
  if (!Array.isArray(c)) return [];
  return c.flatMap((x: unknown) =>
    isRecord(x) && x.type === 'image' && isRecord(x.source) && x.source.type === 'base64' && x.source.data
      ? [{ mediaType: String(x.source.media_type ?? 'image/png'), data: String(x.source.data) }]
      : [],
  );
}

/** The user turn as SDK content: images first, then the text. */
export function userContent(prompt: string, images?: ImageData[]): UserContent {
  if (!images?.length) return prompt;
  // mediaType is a plain string in the protocol; the SDK only lists the image types the API accepts
  return [
    ...images.map((i) => ({
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: i.mediaType as ImageMediaType, data: i.data },
    })),
    ...(prompt ? [{ type: 'text' as const, text: prompt }] : []),
  ];
}

function stringifyContent(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c))
    return c
      .filter((x: unknown) => !isRecord(x) || x.type !== 'image')
      .map((x: unknown) => (typeof x === 'string' ? x : isRecord(x) && x.type === 'text' ? x.text : JSON.stringify(x)))
      .join('\n');
  return c == null ? '' : JSON.stringify(c);
}

/** Used is input + cache read + cache write of the last main-thread call; the window comes from modelUsage of the main model, else the largest. */
export function contextOf(
  usage: ContextUsage | null | undefined,
  modelUsage: unknown,
  mainModel: string | null,
): { context?: { used: number; window: number } } {
  if (!usage || !isRecord(modelUsage)) return {};
  const entries = Object.entries(modelUsage).flatMap(
    ([k, v]): Array<[string, number]> =>
      isRecord(v) && typeof v.contextWindow === 'number' && v.contextWindow > 0 ? [[k, v.contextWindow]] : [],
  );
  if (!entries.length) return {};
  const main = mainModel ? entries.find(([k]) => k === mainModel) : undefined;
  const window = main ? main[1] : Math.max(...entries.map(([, w]) => w));
  const used = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  return { context: { used, window } };
}

/** The side browser is added in ClaudeProcess.launch. */
export function sdkExtras(input: Pick<TurnInput, 'effort' | 'additionalDirectories' | 'attachments'>): Partial<Options> {
  const dirs = [...(input.additionalDirectories ?? []), ...(input.attachments ? [input.attachments] : [])];
  return {
    ...(input.effort && input.effort !== 'default' ? { effort: input.effort } : {}),
    ...(dirs.length ? { additionalDirectories: dirs } : {}),
  };
}

export function toolResultPart(b: { tool_use_id: string; content?: unknown; is_error?: boolean }, parentToolUseId?: string): MessagePart {
  return {
    type: 'tool_result',
    toolUseId: b.tool_use_id,
    content: stringifyContent(b.content),
    ...(imagesOf(b.content).length ? { images: imagesOf(b.content) } : {}),
    ...(b.is_error ? { isError: true } : {}),
    ...(parentToolUseId ? { parentToolUseId } : {}),
  };
}

/** Parts are tagged with the Task/Agent tool_use that started the subagent. */
export function subagentParts(m: Extract<SDKMessage, { type: 'assistant' | 'user' }>, sub: string, out: (p: MessagePart) => void): void {
  const content = m.message?.content;
  if (!Array.isArray(content)) return;
  for (const b of content) {
    if (m.type === 'assistant' && b.type === 'text' && b.text?.trim()) out({ type: 'text', text: b.text, parentToolUseId: sub });
    else if (m.type === 'assistant' && b.type === 'tool_use')
      out({ type: 'tool_use', toolUseId: b.id, name: b.name, input: b.input, parentToolUseId: sub });
    else if (m.type === 'user' && b.type === 'tool_result') out(toolResultPart(b, sub));
  }
}
