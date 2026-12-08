// How the daemon reaches Claude Code, Ollama and API providers; `startDaemon({ engines })` replaces parts of it for tests. Codex and ACP start an executable chosen in lib/providers.ts.

import type { ApiTarget } from '../lib/api-presets.ts';
import { type ControlMcp, type ControlModel, controlMcp, controlModels } from '../lib/claude-control.ts';
import type { Ollama } from '../lib/ollama.ts';
import { ApiChatRuntime } from './api-chat-runtime.ts';
import { ClaudeRuntime } from './claude-runtime.ts';
import { OllamaChatRuntime } from './ollama-chat-runtime.ts';
import type { Runtime } from './runtime.ts';

export interface Engines {
  /** The caller owns the runtime (closeAll). */
  claudeCode(): Runtime;
  /** A runtime for 'chat' sessions: the conversation goes straight to Ollama. */
  chat(ollama: () => Ollama): Runtime;
  /** A runtime for 'chat' sessions of api profiles: the conversation goes straight to the provider. */
  apiChat(target: (profileId: string, model: string) => Promise<ApiTarget>): Runtime;
  /** The models a Claude profile can use, read from Claude Code without spending tokens. */
  claudeModels(env: () => Promise<Record<string, string>>): Promise<ControlModel[]>;
  claudeMcp(env: () => Promise<Record<string, string>>): Promise<ControlMcp[]>;
}

export const defaultEngines: Engines = {
  claudeCode: () => new ClaudeRuntime(),
  chat: (ollama) => new OllamaChatRuntime(ollama),
  apiChat: (target) => new ApiChatRuntime(target),
  claudeModels: controlModels,
  claudeMcp: controlMcp,
};
