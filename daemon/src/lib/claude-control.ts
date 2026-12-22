// Control queries: a Claude Code process started without a prompt (costs no tokens) to read models and MCP status.
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { sdkClaudeBinary } from '../sessions/claude-runtime.ts';

export interface ControlModel {
  value: string;
  displayName: string;
  description: string;
  resolvedModel?: string;
}
/** The models Claude Code offers, and its version (absent from older ones). */
export interface ControlModels {
  models: ControlModel[];
  version: string | null;
}
export interface ControlMcp {
  name: string;
  status: string;
  error?: string;
  serverInfo?: { name: string; version: string };
  tools?: unknown[];
}

const TIMEOUT_MS = 20_000;

async function withControl<T>(env: Record<string, string>, fn: (q: Query) => Promise<T>): Promise<T> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  // an input stream that stays empty and ends when the control call is done
  const never: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        await gate;
        return { value: undefined, done: true };
      },
    }),
  };
  const bin = sdkClaudeBinary(env.PATH);
  const options: Options = { env, ...(bin ? { pathToClaudeCodeExecutable: bin } : {}), executableArgs: [] };
  const q: Query = query({ prompt: never, options });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(q),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('control query timed out')), TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    release();
    try {
      q.close();
    } catch {
      /* already closed */
    }
  }
}

export async function controlModels(env: () => Promise<Record<string, string>>): Promise<ControlModels> {
  return withControl(await env(), async (q) => {
    const init: { models: ControlModel[]; claude_code_version?: unknown } = await q.initializationResult();
    return { models: init.models, version: typeof init.claude_code_version === 'string' ? init.claude_code_version : null };
  });
}

export async function controlMcp(env: () => Promise<Record<string, string>>): Promise<ControlMcp[]> {
  return withControl(await env(), async (q) => q.mcpServerStatus());
}

/** Small TTL cache keyed by string; failed loads are not cached. */
export class TtlCache<T> {
  private m = new Map<string, { at: number; v: Promise<T> }>();
  private ttlMs: number;
  constructor(ttlMs: number) {
    this.ttlMs = ttlMs;
  }
  get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.m.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.v;
    const v = load();
    this.m.set(key, { at: Date.now(), v });
    v.catch(() => {
      if (this.m.get(key)?.v === v) this.m.delete(key);
    });
    return v;
  }
  delete(key: string): void {
    this.m.delete(key);
  }
}
