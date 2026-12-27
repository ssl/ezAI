import { createHash } from 'node:crypto';
import type {
  AgentTask,
  Effort,
  ImageData,
  MessagePart,
  ModelOption,
  PermissionMode,
  SessionKind,
  SessionMessage,
} from '../../../protocol/index.ts';
import type { McpLaunch } from '../lib/mcp-client.ts';
import type { ToolResult } from './browser-tools.ts';

export interface TurnInput {
  credentialVersion?: number; // changes when the account's token changes
  /** Set when the engine's env names the model (Claude Code on another provider): a new model needs a new process. */
  envModel?: string;
  sid: string;
  kind: SessionKind;
  profileId: string;
  model: string;
  cwd: string | null;
  permissionMode: PermissionMode;
  prompt: string;
  /** Only for engines whose provider takes images (PROVIDERS[type].images). */
  images?: ImageData[];
  /** Also the Claude Code message uuid, the anchor for file rewind. */
  messageId?: string;
  /** The user's memory blocks for this account, formatted (see modules/memory.ts); absent when none applies. */
  memory?: string;
  /** Code sessions on Claude Code and Codex: identifies the account's skills (modules/skills.ts), so a change starts a new process. */
  skills?: string;
  /** Codex: the SKILL.md files of ezAI's skills this account must not load. */
  skillsOff?: string[];
  /** Changes with the user's MCP servers this account gets (see modules/mcp.ts), so a change starts a new process; absent when none. */
  mcpKey?: string;
  /** Code sessions: those servers with the values of their secrets, asked for when the engine starts, like `env`. */
  mcpServers?: () => Promise<McpLaunch[]>;
  /** SDK `effort` ('default' = leave unset). */
  effort: Effort;
  /** The side browser is exposed to Claude as mcp__browser__*. */
  browser: boolean;
  /** Builds the in-process browser MCP server. */
  browserServer?: () => Promise<unknown>;
  /** Computer use is exposed to Claude as mcp__computer__*. */
  computer?: boolean;
  /** Runs one computer tool in the daemon, which owns the screen, mouse and keyboard. */
  computerTool?: (name: string, args: unknown) => Promise<ToolResult>;
  /** Pictures from the model on this computer are exposed to Claude as mcp__images__*. */
  drawing?: boolean;
  /** Runs one picture tool in the daemon. */
  imageTool?: (name: string, args: unknown) => Promise<ToolResult>;
  /** Tools Claude may use without asking. */
  autoAllowTools?: string[];
  additionalDirectories: string[];
  /** Code sessions: the folder of the files the user sent along, which the engine may read without asking. */
  attachments?: string;
  sdkSessionId: string | null;
  /**
   * Claude Code, after `sessions.undoTo`: resume `sdkSessionId` at chain entry `at` (SDK `resumeSessionAt`), forgetting what
   * came after it; `dropsTurn` is the prompt of the one turn that goes (`resumeDropsTurn`). A live process is replaced.
   */
  fork?: { at: string; dropsTurn?: string };
  /** CLAUDE_CONFIG_DIR of the profile; transcripts live under <configDir>/projects. */
  configDir: string;
  /** Includes the new user prompt. Chat runtimes need it; Claude resumes via sdkSessionId. */
  history: SessionMessage[];
  /** How this session compacts its conversation (settings and the model's window); absent: the engine's own defaults. */
  compact?: CompactPolicy;
  /** Resolved lazily: the clean env for the Claude Code process. */
  env: () => Promise<Record<string, string>>;
  /** When present the runtime may keep its process alive between turns (background tasks); absent means one-shot. */
  host?: SessionHost;
}

/** Session-level callbacks that outlive a single turn. */
export interface SessionHost {
  /** Upsert of a subagent/background task. */
  task(t: AgentTask): void;
  /** A subagent part that arrived outside a turn (background agent). */
  part(p: MessagePart): void;
  /** The process started a turn on its own (e.g. a background task finished and Claude reacts). Null when a turn is already active. */
  autoTurn(): { sink: TurnSink; signal: AbortSignal; end(err?: unknown): void } | null;
  /** /goal state changed (null = cleared or met). */
  goal?(g: { condition: string; iterations: number; lastReason?: string } | null): void;
  /** Claude Code switched the session model on its own (e.g. fallback after a refusal). Later turns run on `to`. */
  modelSwitched?(sw: { from: string; to: string; reason: 'refusal'; category?: string | null }): void;
  /** Controls of the live process (null when it ended). */
  process(ctl: { stopTask(taskId: string): Promise<void>; close(): void } | null): void;
  /** A line for the log: why the process was started, kept or closed. */
  note?(line: string): void;
}

export interface UsageData {
  costUsd?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Context fill after the turn (used = input + cache read + cache write of the last main-thread call). */
  context?: { used: number; window: number };
}
export interface ApprovalRequest {
  tool: string;
  input: unknown;
  suggestions?: unknown[];
  /** A rule in the user's own Claude Code settings says to ask for this, whatever the mode. */
  askRule?: boolean;
}
export interface ApprovalDecision {
  allow: boolean;
  remember?: 'session';
  /** Answers to AskUserQuestion / an edited plan: becomes the tool's input. */
  updatedInput?: Record<string, unknown>;
}

/** The sessions module turns these callbacks into stored rows and protocol events. */
export interface TurnSink {
  /** Streaming chunk of the assistant message `messageId`. */
  delta(messageId: string, part: 'text' | 'thinking', text: string): void;
  /** A complete assistant message (id should equal the streamed messageId, if any). */
  message(parts: MessagePart[], model?: string, id?: string): void;
  /** tool_use / tool_result part (attached to the current assistant message in history). */
  tool(part: MessagePart): void;
  approval(req: ApprovalRequest): Promise<ApprovalDecision>;
  usage(u: UsageData): void;
  /** Runtime learned the sdk session id (needed for resume). */
  sdkSession(id: string): void;
  /** Latest SDK rate_limit_info (subscription windows). */
  rateLimit(info: unknown): void;
  /** Subscription usage limit hit. */
  limit(message: string): void;
  /** The reply stopped at the model's output limit (direct API chat only). */
  cutOff?(): void;
  /** The models the agent offers on this account, for engines that only tell per session (ACP). */
  models(options: ModelOption[]): void;
  /** The engine began to compact the conversation. */
  compacting?(): void;
  /** The conversation was compacted; `summary` only from ezAI's own chats, which send it in place of what came before. */
  compacted?(c: Compacted): void;
}

export interface Compacted {
  auto: boolean;
  summary?: string;
  tokensBefore?: number;
}

/** What the settings say about compacting, with the context window of the session's model when ezAI knows it. */
export interface CompactPolicy {
  auto: boolean;
  /** Share of `window`, in percent, at which the conversation is compacted on its own. */
  percent: number;
  window?: number;
  /** The context the last turn filled, when known. */
  used?: number;
}

/** The token count at which `p` compacts on its own; undefined when it does not, or the window is unknown. */
export function autoCompactAt(p: CompactPolicy | undefined): number | undefined {
  return p?.auto && p.window ? Math.floor((p.window * p.percent) / 100) : undefined;
}

/** `/compact`, with what the user asked the summary to focus on; null for any other prompt. */
export function compactCommand(prompt: string): { instructions: string } | null {
  const m = /^\s*\/compact(?:\s+([\s\S]*))?$/.exec(prompt);
  return m ? { instructions: (m[1] ?? '').trim() } : null;
}

export interface Runtime {
  /** Resolves when the turn is complete; must stop quickly when `signal` aborts. */
  run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void>;
  /** Feeds a message into the running turn; false when that is not possible. A runtime in another process answers with a promise. */
  inject?(sid: string, prompt: string, images?: ImageData[], messageId?: string): boolean | Promise<boolean>;
  /** Claude Code only: put the files back as they were at a user message. */
  rewind?(
    sid: string,
    messageId: string,
    dryRun: boolean,
  ): Promise<{ canRewind: boolean; error?: string; filesChanged?: string[]; insertions?: number; deletions?: number }>;
  /** Claude Code only: MCP servers of the live process. */
  mcp?(sid: string): Promise<Array<{ name: string; status: string; error?: string; tools?: number }> | null>;
  /** Claude Code only: every slash command the live process knows (built-ins like /goal, skills, custom). */
  commands?(sid: string): Promise<Array<{ name: string; description: string; hint?: string }> | null>;
  mcpToggle?(sid: string, name: string, enabled: boolean): Promise<boolean>;
  /** Applies to the live process as soon as its engine can, for Claude and a Google permission mode also mid-turn. */
  configure?(sid: string, c: { model?: string; permissionMode?: PermissionMode }): Promise<void>;
  /** Ends a session's persistent process, if any. */
  close?(sid: string): void;
  closeAll?(): void;
}

/** How Claude Code's refusal of a `fork` starts (SDK `resumeDropsTurn`): the transcript holds more than that one turn. */
export const RESUME_REJECTED = 'Resume rejected by --resume-drops-turn:';

/** Deadline for a run no user can stop, so a client that hangs does not hang the op forever. EZAI_ONE_OFF_TIMEOUT_MS overrides `ms` (tests). */
export function oneOffDeadline(ms: number): AbortSignal {
  const v = Number(process.env.EZAI_ONE_OFF_TIMEOUT_MS);
  return AbortSignal.timeout(Number.isFinite(v) && v > 0 ? v : ms);
}

/** The system prompt of chat sessions (no tools): API chats and Claude chats through the SDK. */
export function chatSystemPrompt(now = new Date()): string {
  return `You are a helpful assistant in ezAI, a chat app. Answer in Markdown. Today is ${now.toISOString().slice(0, 10)}.`;
}

/** Part of a warm process's key: a new memory text starts a new process that resumes the conversation. */
export function memoryKey(memory: string | undefined): string | null {
  return memory ? createHash('sha256').update(memory).digest('hex').slice(0, 16) : null;
}

/** A system prompt with the user's memory after it. */
export function withMemory(system: string, memory: string | undefined): string {
  return memory ? `${system}\n\n${memory}` : system;
}
