// How the daemon reaches Claude Code and Ollama; `startDaemon({ engines })` replaces parts of it for tests. Codex and ACP start an executable chosen in lib/providers.ts.
import { type ControlMcp, type ControlModel, controlMcp, controlModels } from '../lib/claude-control.ts';
import type { Ollama } from '../lib/ollama.ts';
import { ClaudeRuntime } from './claude-runtime.ts';
import { OllamaChatRuntime } from './ollama-chat-runtime.ts';
import type { Runtime } from './runtime.ts';

export interface Engines {
  /** The caller owns the runtime (closeAll). */
  claudeCode(): Runtime;
  /** A runtime for 'chat' sessions: the conversation goes straight to Ollama. */
  chat(ollama: () => Ollama): Runtime;
  /** The models a Claude profile can use, read from Claude Code without spending tokens. */
  claudeModels(env: () => Promise<Record<string, string>>): Promise<ControlModel[]>;
  claudeMcp(env: () => Promise<Record<string, string>>): Promise<ControlMcp[]>;
}

export const defaultEngines: Engines = {
  claudeCode: () => new ClaudeRuntime(),
  chat: (ollama) => new OllamaChatRuntime(ollama),
  claudeModels: controlModels,
  claudeMcp: controlMcp,
};
