// Subscriptions are only ever used by the provider's own client; ezAI never sees their login tokens (except Claude setup tokens).
import { accessSync, constants } from 'node:fs';
import type { ProfileType } from '../../../protocol/index.ts';
import type { ProfileConfig } from '../core/config.ts';
import { findOnPath } from './bin-path.ts';

/** Sessions can only be resumed by the engine that created them. */
export type Engine = 'claude-code' | 'codex' | 'acp';
/** What runs chat sessions (no tools). */
export type ChatEngine = 'ollama' | 'api' | 'claude-sdk';
export type EngineProfile = Pick<ProfileConfig, 'type' | 'codeProtocol'>;

export interface ProviderDef {
  type: ProfileType;
  name: string;
  /** null: depends on the profile (api: its code protocol). */
  engine: Engine | null;
  binary: string | null;
  override: string | null; // env var that points at another executable (tests, unusual installs)
  install: string | null; // command the user runs themselves; ezAI never installs software
  docs: string;
  /** The engine takes images attached to a message; false = ezAI refuses them rather than drop them. */
  images: boolean;
}

export const PROVIDERS: Record<ProfileType, ProviderDef> = {
  claude: {
    type: 'claude',
    name: 'Claude',
    engine: 'claude-code',
    binary: 'claude',
    override: 'EZAI_CLAUDE_BIN',
    install: 'curl -fsSL https://claude.ai/install.sh | bash',
    docs: 'https://code.claude.com/docs',
    images: true,
  },
  chatgpt: {
    type: 'chatgpt',
    name: 'ChatGPT',
    engine: 'codex',
    binary: 'codex',
    override: 'EZAI_CODEX_BIN',
    install: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    docs: 'https://github.com/openai/codex',
    images: false,
  },
  google: {
    type: 'google',
    name: 'Google',
    engine: 'acp',
    binary: 'agy',
    override: 'EZAI_AGY_BIN',
    install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    docs: 'https://antigravity.google/docs/cli/headless',
    images: false,
  },
  ollama: {
    type: 'ollama',
    name: 'Ollama',
    engine: 'claude-code',
    binary: null,
    override: null,
    install: null,
    docs: 'https://ollama.com/download',
    images: true,
  },
  api: {
    type: 'api',
    name: 'API',
    engine: null,
    binary: null,
    override: null,
    install: null,
    docs: '',
    images: true,
  },
};

export function engineOf(p: EngineProfile): Engine {
  const engine = PROVIDERS[p.type].engine;
  if (engine) return engine;
  return p.codeProtocol === 'anthropic' ? 'claude-code' : 'codex';
}

export function chatEngineOf(p: EngineProfile): ChatEngine | null {
  return p.type === 'claude' ? 'claude-sdk' : p.type === 'ollama' ? 'ollama' : p.type === 'api' ? 'api' : null;
}

export interface AgentCommand {
  command: string;
  args: string[];
}

/** The executable (plus fixed leading args) for a provider's agent client, or null when it is not installed. */
export function agentCommand(type: 'chatgpt' | 'google', path: string | undefined): AgentCommand | null {
  const def = PROVIDERS[type];
  const override = def.override ? process.env[def.override] : undefined;
  if (override) {
    try {
      accessSync(override, constants.X_OK);
      return { command: override, args: [] };
    } catch {
      return null;
    }
  }
  if (!def.binary) return null;
  const found = findOnPath(def.binary, path);
  return found ? { command: found, args: [] } : null;
}

/** Subcommand that speaks the machine protocol. */
export const PROTOCOL_ARGS = { chatgpt: ['app-server'], google: ['acp'] } as const;
