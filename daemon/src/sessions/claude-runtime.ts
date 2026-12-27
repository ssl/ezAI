import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CanUseTool,
  McpSdkServerConfigWithInstance,
  McpServerConfig,
  NonNullableUsage,
  Options,
  Query,
  SDKActiveGoalMessage,
  SDKAssistantMessage,
  SDKMessage,
  SDKResultMessage,
  SDKTaskUpdatedMessage,
  SDKUserMessage,
  PermissionMode as SdkPermissionMode,
} from '@anthropic-ai/claude-agent-sdk';
import type { AgentTask, Effort, ImageData, MessagePart, PermissionMode } from '../../../protocol/index.ts';
import { ezaiHome } from '../core/config.ts';
import { findOnPath } from '../lib/bin-path.ts';
import { errText as thrownText } from '../lib/errors.ts';
import type { McpLaunch } from '../lib/mcp-client.ts';
import {
  contextOf,
  looksLikeLimit,
  MODE_MAP,
  sdkExtras,
  subagentParts,
  TASK_STATUS,
  toolResultPart,
  userContent,
} from './claude-sdk-mapping.ts';
import { buildComputerMcp } from './computer-tools.ts';
import { buildImageMcp } from './image-tools.ts';
import {
  chatSystemPrompt,
  memoryKey,
  RESUME_REJECTED,
  type Runtime,
  type SessionHost,
  type TurnInput,
  type TurnSink,
  withMemory,
} from './runtime.ts';

type SystemMessage = Extract<SDKMessage, { type: 'system' }>;

/**
 * Where a chat's Claude Code runs: a folder of its own, so no project's files or settings come along. One folder for
 * every account, because Claude Code finds a transcript by its folder, and a chat moved to another account resumes it.
 */
function chatDir(): string {
  const dir = join(ezaiHome(), 'chat');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The user's installed `claude` binary is preferred over the SDK's bundled build. */
export function resolveClaudeBinary(path: string | undefined): string | undefined {
  if (process.env.EZAI_CLAUDE_BIN) return process.env.EZAI_CLAUDE_BIN;
  return findOnPath('claude', path) ?? undefined;
}

/** The oldest Claude Code the Agent SDK can start: older ones cannot read MCP servers from stdin, and the SDK ends them. */
export const SDK_MIN_CLAUDE = '2.1.326';

/** -1, 0 or 1 as dotted version `a` is older, the same or newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

const versionCache = new Map<string, string | null>();
/** `claude --version` of a binary, cached by path and modification time (an update replaces the file). */
function claudeVersion(bin: string): string | null {
  let key = bin;
  try {
    key = `${bin}:${statSync(bin).mtimeMs}`;
  } catch {
    /* not statable: cache by path */
  }
  if (versionCache.has(key)) return versionCache.get(key) ?? null;
  let v: string | null = null;
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
    v = /\d+\.\d+\.\d+/.exec(out)?.[0] ?? null;
  } catch {
    v = null;
  }
  versionCache.set(key, v);
  return v;
}

/**
 * The executable the Agent SDK starts: the user's `claude` when it is new enough for this SDK, otherwise undefined, so
 * the SDK uses its bundled build. EZAI_CLAUDE_BIN is always taken as given.
 */
export function sdkClaudeBinary(path: string | undefined): string | undefined {
  if (process.env.EZAI_CLAUDE_BIN) return process.env.EZAI_CLAUDE_BIN;
  const bin = resolveClaudeBinary(path);
  if (!bin) return undefined;
  const v = claudeVersion(bin);
  return v && compareVersions(v, SDK_MIN_CLAUDE) >= 0 ? bin : undefined;
}

/** How long an idle process (no turn, no running task) stays alive. */
export function processIdleMs(): number {
  const v = Number(process.env.EZAI_PROCESS_IDLE_MS);
  return Number.isFinite(v) && v > 0 ? v : 15 * 60_000;
}

/** What this runtime uses of the SDK's Query. `active_goal` arrives on the stream but is not part of the SDK's SDKMessage union. */
type SdkQuery = AsyncIterable<SDKMessage | SDKActiveGoalMessage> &
  Pick<
    Query,
    | 'interrupt'
    | 'setModel'
    | 'setPermissionMode'
    | 'applyFlagSettings'
    | 'stopTask'
    | 'close'
    | 'rewindFiles'
    | 'mcpServerStatus'
    | 'supportedCommands'
    | 'toggleMcpServer'
  >;
/** The SDK's `query()`; a parameter of the runtime so tests can run it without Claude Code. */
export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => SdkQuery;
const sdkQuery = async (): Promise<QueryFn> => (await import('@anthropic-ai/claude-agent-sdk')).query;

/** Prompt stream for the SDK's streaming-input mode. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: Array<(r: IteratorResult<SDKUserMessage, undefined>) => void> = [];
  private ended = false;
  push(m: SDKUserMessage): void {
    const w = this.waiters.shift();
    if (w) w({ value: m, done: false });
    else this.items.push(m);
  }
  end(): void {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage, undefined> {
    return {
      next: () => {
        const m = this.items.shift();
        return m
          ? Promise.resolve({ value: m, done: false })
          : this.ended
            ? Promise.resolve<IteratorReturnResult<undefined>>({ value: undefined, done: true })
            : new Promise<IteratorResult<SDKUserMessage, undefined>>((r) => this.waiters.push(r));
      },
    };
  }
}

interface Turn {
  sink: TurnSink;
  signal: AbortSignal;
  resolve(): void;
  reject(e: unknown): void;
  streamId: string | null;
  limitMsg: string | null;
  mainModel: string | null;
  lastMainUsage: SDKAssistantMessage['message']['usage'] | null;
  interrupted: boolean;
}

const noopHost: SessionHost = { task() {}, part() {}, autoTurn: () => null, process() {} };

/** What a process was started with. Model, permission mode and effort are switched live; a change of anything here needs a new one. */
const startSettings = (i: TurnInput) => ({
  account: [i.profileId, i.kind, i.configDir],
  'sign-in': i.credentialVersion ?? 0,
  folder: i.cwd,
  browser: i.browser,
  'computer use': i.computer === true,
  pictures: i.drawing === true,
  'extra folders': [i.additionalDirectories, i.attachments ?? null],
  'model in the environment': i.envModel ?? null,
  memory: memoryKey(i.memory),
  'MCP servers': i.mcpKey ?? null,
  skills: i.skills ?? null,
  // the window is left out, like the others: Claude Code reports it only after the first turn
  compacting: i.compact ? [i.compact.auto, i.compact.percent] : null,
});
type StartSettings = ReturnType<typeof startSettings>;
type StartSetting = keyof StartSettings;
/** These cannot wait for the background tasks: the process would go on as someone else, or somewhere else. */
const AT_ONCE: ReadonlySet<StartSetting> = new Set(['account', 'sign-in', 'folder']);

const changedSettings = (a: StartSettings, b: StartSettings): StartSetting[] =>
  (Object.keys(a) as StartSetting[]).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));

/**
 * Claude Code compacts on its own by default; the settings switch that off or move its threshold. The window is passed only
 * for a provider other than Anthropic, whose models Claude Code does not know.
 */
export function compactEnv(i: Pick<TurnInput, 'compact' | 'envModel'>): Record<string, string> {
  const p = i.compact;
  if (!p) return {};
  if (!p.auto) return { DISABLE_AUTO_COMPACT: '1' };
  return {
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(p.percent),
    ...(i.envModel && p.window ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(p.window) } : {}),
  };
}

/** The user's MCP servers from ezAI's MCP page, as the SDK takes them. */
export function sdkMcpServers(list: McpLaunch[]): Record<string, McpServerConfig> {
  return Object.fromEntries(
    list.map((s): [string, McpServerConfig] => [
      s.name,
      s.transport === 'stdio'
        ? { type: 'stdio', command: s.command, args: s.args, env: s.env }
        : { type: s.transport, url: s.url, headers: s.headers },
    ]),
  );
}

/** How long an interrupted turn may take to end with its result before the process is given up on. */
export const INTERRUPT_GRACE_MS = 5000;

/** One long-lived Claude Code process for one ezAI session (streaming input). */
class ClaudeProcess {
  private settings: StartSettings;
  private effort: Effort;
  private released = false;
  interruptGraceMs = INTERRUPT_GRACE_MS;
  private q: SdkQuery;
  private queue: InputQueue;
  private cur: Turn | null = null;
  private tasks = new Map<string, AgentTask>();
  private idle: ReturnType<typeof setTimeout> | null = null;
  private stderrTail = '';
  private model: string;
  private mode: SdkPermissionMode;
  /** A chat has no tools, so its permission mode never changes. */
  private chat: boolean;
  closed = false;
  sdkSessionId: string | null;

  private host: SessionHost;
  private onClosed: (p: ClaudeProcess) => void;

  /** Rejects (and leaves nothing behind) when the account's environment cannot be built. */
  static async launch(
    input: TurnInput,
    host: SessionHost,
    onClosed: (p: ClaudeProcess) => void,
    loadQuery: () => Promise<QueryFn>,
  ): Promise<ClaudeProcess> {
    const env = { ...(await input.env()), ...compactEnv(input) };
    const browser = input.kind === 'code' && input.browser && input.browserServer ? await input.browserServer() : null;
    const computer = input.kind === 'code' && input.computer && input.computerTool ? await buildComputerMcp(input.computerTool) : null;
    const images = input.kind === 'code' && input.drawing && input.imageTool ? await buildImageMcp(input.imageTool) : null;
    const ezaiMcp = {
      ...(browser ? { browser: browser as McpSdkServerConfigWithInstance } : {}),
      ...(computer ? { computer: computer as McpSdkServerConfigWithInstance } : {}),
      ...(images ? { images: images as McpSdkServerConfigWithInstance } : {}),
    };
    const userMcp = input.kind === 'code' && input.mcpServers ? sdkMcpServers(await input.mcpServers()) : {};
    const claudeBin = sdkClaudeBinary(env.PATH);
    // the SDK's callbacks need the process and the process needs the SDK's query: they meet here
    let proc: ClaudeProcess | null = null;
    const common = {
      model: input.model,
      env,
      // this process's node flags (e.g. node --test) must never reach Claude Code
      ...(claudeBin ? { pathToClaudeCodeExecutable: claudeBin } : {}),
      executableArgs: [],
      stderr: (d: string) => proc?.onStderr(d),
      includePartialMessages: true,
      ...(input.sdkSessionId ? { resume: input.sdkSessionId } : {}),
      ...(input.sdkSessionId && input.fork
        ? { resumeSessionAt: input.fork.at, ...(input.fork.dropsTurn ? { resumeDropsTurn: input.fork.dropsTurn } : {}) }
        : {}),
    } satisfies Options;
    const options: Options =
      input.kind === 'chat'
        ? {
            ...common,
            // a chat: no tools, no MCP servers, no skills, and nothing of the user's Claude Code settings or CLAUDE.md
            tools: [],
            mcpServers: {},
            strictMcpConfig: true,
            settingSources: [],
            skills: [],
            // not recorded in the transcript: a resumed chat has to pick up a changed memory
            systemPrompt: { type: 'custom', prompt: withMemory(chatSystemPrompt(), input.memory), snapshot: false },
            permissionMode: 'default',
            canUseTool: async () => ({ behavior: 'deny', message: 'Chat sessions have no tools' }),
            cwd: chatDir(),
          }
        : {
            ...common,
            permissionMode: MODE_MAP[input.permissionMode] ?? 'default',
            // Claude Code's own prompt (the SDK's default is a bare one); not recorded, so a resumed session gets a changed memory
            systemPrompt: {
              type: 'preset',
              preset: 'claude_code',
              snapshot: false,
              ...(input.memory ? { append: input.memory } : {}),
            },
            ...sdkExtras(input),
            // next to the servers of the account's own settings; browserServer() is typed unknown in TurnInput, it returns what createSdkMcpServer() built
            ...(Object.keys(ezaiMcp).length || Object.keys(userMcp).length ? { mcpServers: { ...userMcp, ...ezaiMcp } } : {}),
            ...(Object.keys(ezaiMcp).length ? { allowedTools: input.autoAllowTools ?? [] } : {}),
            // bypass must be allowed at launch so it can be switched to later without a restart
            allowDangerouslySkipPermissions: true,
            // CLAUDE.md, skills, commands, hooks and project MCP servers, as in Claude Code itself
            settingSources: ['user', 'project', 'local'],
            enableFileCheckpointing: true,
            canUseTool: async (tool, toolInput, opts) =>
              proc ? proc.approve(tool, toolInput, opts) : { behavior: 'deny', message: 'No active turn' },
            forwardSubagentText: true,
            ...(input.cwd ? { cwd: input.cwd } : {}),
          };
    const query = await loadQuery();
    const queue = new InputQueue();
    proc = new ClaudeProcess(input, host, onClosed, queue, query({ prompt: queue, options }));
    return proc;
  }

  private constructor(input: TurnInput, host: SessionHost, onClosed: (p: ClaudeProcess) => void, queue: InputQueue, q: SdkQuery) {
    this.host = host;
    this.onClosed = onClosed;
    this.queue = queue;
    this.q = q;
    this.settings = startSettings(input);
    this.effort = input.effort;
    this.model = input.model;
    this.chat = input.kind === 'chat';
    this.mode = this.chat ? 'default' : (MODE_MAP[input.permissionMode] ?? 'default');
    this.sdkSessionId = input.sdkSessionId;
    this.host.process({ stopTask: (id) => this.q.stopTask(id), close: () => this.close('asked to') });
    void this.pump();
  }

  private onStderr(d: string): void {
    this.stderrTail = (this.stderrTail + d).slice(-2000);
  }

  private approve: CanUseTool = async (tool, toolInput, opts) => {
    const t = this.cur;
    if (!t) return { behavior: 'deny', message: 'No active turn' };
    const d = await t.sink.approval({
      tool,
      input: toolInput,
      suggestions: opts.suggestions,
      ...(opts.matchedAskRule ? { askRule: true } : {}),
    });
    // no updatedPermissions: a suggestion can write a settings file or change the mode, and what is remembered is ezAI's own rule
    return d.allow ? { behavior: 'allow', updatedInput: d.updatedInput ?? toolInput } : { behavior: 'deny', message: 'Denied by the user' };
  };

  /** Why a turn with `input` needs a new process; null when this one can take it. */
  mustGo(input: TurnInput): string | null {
    if (this.closed) return 'it has ended';
    if (input.fork) return 'the conversation goes back to an earlier message';
    const changed = changedSettings(this.settings, startSettings(input));
    if (!changed.length) return null;
    const n = this.runningTasks;
    if (!n || changed.some((k) => AT_ONCE.has(k))) return `changed: ${changed.join(', ')}`;
    this.host.note?.(`keeping the engine for ${n} running tasks; new settings wait for them: ${changed.join(', ')}`);
    return null;
  }

  get busy(): boolean {
    return !!this.cur;
  }
  get runningTasks(): number {
    return [...this.tasks.values()].filter((t) => t.status === 'running' || t.status === 'pending').length;
  }

  /** Resolves at the turn's result. An abort interrupts; background tasks survive. */
  async turn(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    if (this.cur) throw new Error('a turn is already running in this session');
    if (this.idle) {
      clearTimeout(this.idle);
      this.idle = null;
    }
    await this.configure({ model: input.model, ...(this.chat ? {} : { permissionMode: input.permissionMode }) });
    await this.setEffort(input.effort);
    // stopped while the process was starting or being configured: a prompt queued now would still run
    if (signal.aborted) {
      this.scheduleIdle();
      return;
    }
    // the process may have ended before or while it was being configured: a prompt queued now would never be read
    if (this.closed) {
      throw new Error(`Claude Code is no longer running${this.stderrTail ? `: ${this.stderrTail.trim().slice(-500)}` : ''}`);
    }
    if (this.sdkSessionId) sink.sdkSession(this.sdkSessionId);
    await new Promise<void>((resolve, reject) => {
      let fallback: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        signal.removeEventListener('abort', onAbort);
        if (fallback) clearTimeout(fallback);
      };
      const t: Turn = {
        sink,
        signal,
        streamId: null,
        limitMsg: null,
        mainModel: null,
        lastMainUsage: null,
        interrupted: false,
        resolve: () => {
          done();
          resolve();
        },
        reject: (e) => {
          done();
          reject(e);
        },
      };
      const onAbort = () => {
        t.interrupted = true;
        this.q.interrupt().catch(() => {});
        // the interrupted turn ends with a result; if it doesn't, give up on this process
        fallback = setTimeout(() => {
          if (this.cur === t) {
            this.cur = null;
            t.resolve();
            this.close('it did not stop when it was interrupted');
          }
        }, this.interruptGraceMs);
      };
      this.cur = t;
      signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push({
        type: 'user',
        message: { role: 'user', content: userContent(input.prompt, input.images) },
        parent_tool_use_id: null,
        ...(input.messageId ? { uuid: input.messageId } : {}),
      } as SDKUserMessage);
    });
  }

  /** Mid-turn message: Claude Code picks it up at its next step, inside the running turn. */
  inject(prompt: string, images?: ImageData[], messageId?: string): boolean {
    if (this.closed || !this.cur) return false;
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: userContent(prompt, images) },
      parent_tool_use_id: null,
      ...(messageId ? { uuid: messageId } : {}),
    } as SDKUserMessage);
    return true;
  }

  /** Takes effect at Claude's next request. */
  async configure(c: { model?: string; permissionMode?: PermissionMode }): Promise<void> {
    if (this.closed) return;
    if (this.chat) c = { model: c.model };
    if (c.model && c.model !== this.model) {
      await this.q.setModel(c.model);
      this.model = c.model;
    }
    const mode = c.permissionMode ? (MODE_MAP[c.permissionMode] ?? 'default') : null;
    if (mode && mode !== this.mode) {
      await this.q.setPermissionMode(mode);
      this.mode = mode;
    }
  }

  private async setEffort(effort: Effort): Promise<void> {
    if (this.closed || this.chat || effort === this.effort) return;
    try {
      await this.q.applyFlagSettings({ effortLevel: effort === 'default' ? null : effort });
      this.host.note?.(`effort ${this.effort} -> ${effort}`);
      this.effort = effort;
    } catch (e) {
      // the turn goes on at the old effort, and the next one tries again
      this.host.note?.(`could not switch the effort to ${effort}: ${thrownText(e)}`);
    }
  }

  private lastCost = 0;
  /** total_cost_usd is cumulative for the process; report what this turn added. */
  private costDelta(total: unknown): { costUsd?: number } {
    if (typeof total !== 'number') return {};
    const d = Math.max(0, total - this.lastCost);
    this.lastCost = total;
    return d > 0 ? { costUsd: d } : {};
  }

  async rewind(messageId: string, dryRun: boolean) {
    return this.q.rewindFiles(messageId, { dryRun });
  }
  async mcp() {
    const list = await this.q.mcpServerStatus();
    return list.map((x) => ({
      name: x.name,
      status: x.status,
      ...(x.error ? { error: x.error } : {}),
      ...(Array.isArray(x.tools) ? { tools: x.tools.length } : {}),
    }));
  }
  async commands() {
    return (await this.q.supportedCommands()).map((c) => ({
      name: String(c.name),
      description: String(c.description ?? ''),
      ...(c.argumentHint ? { hint: String(c.argumentHint) } : {}),
    }));
  }
  async mcpToggle(name: string, enabled: boolean) {
    await this.q.toggleMcpServer(name, enabled);
    return true;
  }

  /** `why` goes to the log, with the tasks that end with the process. */
  close(why: string): void {
    if (this.closed) return;
    this.closed = true;
    const n = this.runningTasks;
    this.host.note?.(`closing the engine: ${why}${n ? `; ${n} running tasks stop with it` : ''}`);
    if (this.idle) clearTimeout(this.idle);
    this.queue.end();
    try {
      this.q.close();
    } catch {
      /* already closed */
    }
  }

  /**
   * Tells the session that this process and its tasks are over, once. A process that is replaced tells it before the new one
   * starts: closing can take long, and said afterwards it would take the controls of the new process away.
   */
  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      for (const task of this.tasks.values())
        if (task.status === 'running' || task.status === 'pending' || task.status === 'paused')
          this.upsertTask(task.id, { status: 'stopped' });
    } finally {
      this.host.process(null);
    }
  }

  private scheduleIdle(): void {
    if (this.closed || this.cur || this.runningTasks > 0) return;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (!this.cur && this.runningTasks === 0) this.close('nothing to do for a while');
    }, processIdleMs());
    this.idle.unref?.();
  }

  private upsertTask(id: string, patch: Partial<AgentTask>): void {
    const prev = this.tasks.get(id);
    const t: AgentTask = {
      id,
      type: 'task',
      description: '',
      status: 'running',
      background: false,
      startedAt: new Date().toISOString(),
      ...prev,
      ...patch,
    };
    // a task that is resumed keeps its id, and its new run its own times
    if (prev?.endedAt && (patch.status === 'running' || patch.status === 'pending')) {
      delete t.endedAt;
      t.startedAt = new Date().toISOString();
    }
    if (t.status !== 'running' && t.status !== 'pending' && t.status !== 'paused' && !t.endedAt) t.endedAt = new Date().toISOString();
    this.tasks.set(id, t);
    this.host.task(t);
    this.scheduleIdle();
  }

  private onSystem(m: SystemMessage): void {
    switch (m.subtype) {
      case 'status':
        if (m.status === 'compacting') this.cur?.sink.compacting?.();
        break;
      case 'compact_boundary':
        this.cur?.sink.compacted?.({
          auto: m.compact_metadata.trigger === 'auto',
          ...(m.compact_metadata.pre_tokens ? { tokensBefore: m.compact_metadata.pre_tokens } : {}),
        });
        break;
      case 'model_refusal_fallback':
        // the main thread fell back and Claude Code swapped the session model: follow it, so a later switch back really happens
        if (m.scope !== 'local' && m.fallback_model) {
          const from = String(m.original_model ?? this.model);
          this.model = String(m.fallback_model);
          this.host.modelSwitched?.({ from, to: this.model, reason: 'refusal', category: m.api_refusal_category ?? null });
        }
        break;
      case 'task_started':
        this.upsertTask(m.task_id, {
          type: m.task_type ?? (m.subagent_type ? 'agent' : 'task'),
          description: m.description ?? '',
          status: 'running',
          background: !!m.is_backgrounded,
          ...(m.tool_use_id ? { toolUseId: m.tool_use_id } : {}),
          ...(m.subagent_type ? { subagentType: m.subagent_type } : {}),
        });
        break;
      case 'task_progress':
        this.upsertTask(m.task_id, {
          ...(m.description ? { description: m.description } : {}),
          ...(m.summary ? { summary: m.summary } : {}),
          ...(m.last_tool_name ? { lastTool: m.last_tool_name } : {}),
          ...(m.usage ? { tokens: m.usage.total_tokens, toolUses: m.usage.tool_uses, durationMs: m.usage.duration_ms } : {}),
        });
        break;
      case 'task_updated': {
        const p: SDKTaskUpdatedMessage['patch'] = m.patch ?? {};
        this.upsertTask(m.task_id, {
          ...(p.status ? { status: TASK_STATUS[p.status] ?? 'running' } : {}),
          ...(p.description ? { description: p.description } : {}),
          ...(p.is_backgrounded !== undefined ? { background: !!p.is_backgrounded } : {}),
          ...(p.error ? { summary: p.error } : {}),
          ...(p.end_time ? { endedAt: new Date(p.end_time).toISOString() } : {}),
        });
        break;
      }
      case 'task_notification':
        this.upsertTask(m.task_id, {
          status: TASK_STATUS[m.status] ?? 'completed',
          ...(m.summary ? { summary: m.summary } : {}),
          ...(m.usage ? { tokens: m.usage.total_tokens, toolUses: m.usage.tool_uses, durationMs: m.usage.duration_ms } : {}),
        });
        break;
      case 'background_tasks_changed':
        this.setBackgroundTasks(m.tasks ?? []);
        break;
    }
  }

  /**
   * The whole list of live background tasks, sent at every change. It holds what the start and end messages may miss, such as
   * a subagent that was resumed; a task that left it without a word has ended.
   */
  private setBackgroundTasks(live: Extract<SystemMessage, { subtype: 'background_tasks_changed' }>['tasks']): void {
    const ids = new Set(live.map((t) => t.task_id));
    for (const t of live) {
      const known = this.tasks.get(t.task_id);
      // a watcher that is no activity must not keep the process alive
      if (t.ambient && !known) continue;
      if (known?.background && (known.status === 'running' || known.status === 'pending')) continue;
      this.upsertTask(t.task_id, {
        status: 'running',
        background: true,
        type: known?.type ?? t.task_type,
        description: known?.description || t.description,
        ...(t.subagent_type ? { subagentType: t.subagent_type } : {}),
      });
    }
    for (const t of [...this.tasks.values()])
      if (t.background && !ids.has(t.id) && (t.status === 'running' || t.status === 'pending'))
        this.upsertTask(t.id, { status: 'stopped' });
  }

  private ensureTurn(): Turn | null {
    if (this.cur) return this.cur;
    const a = this.host.autoTurn();
    if (!a) return null;
    const t: Turn = {
      sink: a.sink,
      signal: a.signal,
      streamId: null,
      limitMsg: null,
      mainModel: null,
      lastMainUsage: null,
      interrupted: false,
      resolve: () => a.end(),
      reject: (e) => a.end(e),
    };
    a.signal.addEventListener(
      'abort',
      () => {
        t.interrupted = true;
        this.q.interrupt().catch(() => {});
      },
      { once: true },
    );
    if (this.idle) {
      clearTimeout(this.idle);
      this.idle = null;
    }
    this.cur = t;
    return t;
  }

  private async pump(): Promise<void> {
    let err: unknown = null;
    try {
      for await (const m of this.q) {
        // replaced: what it still says as it ends is for nobody
        if (this.released) continue;
        if (typeof m.session_id === 'string' && m.session_id && m.session_id !== this.sdkSessionId) {
          this.sdkSessionId = m.session_id;
          this.cur?.sink.sdkSession(m.session_id);
        }
        if (m.type === 'active_goal') {
          const v = m.value;
          this.host.goal?.(
            v
              ? {
                  condition: String(v.condition),
                  iterations: Number(v.iterations ?? 0),
                  ...(v.last_reason ? { lastReason: String(v.last_reason) } : {}),
                }
              : null,
          );
          continue;
        }
        if (m.type === 'system') {
          this.onSystem(m);
          continue;
        }
        const sub: string | null = ('parent_tool_use_id' in m ? m.parent_tool_use_id : null) ?? null;
        const t = (m.type === 'assistant' || m.type === 'stream_event') && !sub ? this.ensureTurn() : this.cur;
        if (!t) {
          if (sub && (m.type === 'assistant' || m.type === 'user')) subagentParts(m, sub, (p) => this.host.part(p));
          continue;
        }
        this.handle(t, m, sub);
        if (m.type === 'result') {
          this.cur = null;
          try {
            this.finish(t, m);
          } catch (e) {
            // the turn is not `cur` any more, so nothing else would settle it
            t.reject(e);
          }
          this.scheduleIdle();
        }
      }
    } catch (e) {
      err = e;
    }
    // the stream ended or a handler threw: the child process has to go too
    if (!this.closed) {
      this.host.note?.(
        `the engine ended on its own${err ? `: ${thrownText(err)}` : ''}${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ''}`,
      );
      this.queue.end();
      try {
        this.q.close();
      } catch {
        /* already closed */
      }
    }
    this.closed = true;
    if (this.idle) clearTimeout(this.idle);
    const t = this.cur;
    this.cur = null;
    // nobody awaits the pump, so what a callback of the session throws ends the turn instead of escaping
    let failed: unknown = null;
    try {
      if (t?.limitMsg && !t.interrupted && !t.signal.aborted) t.sink.limit(t.limitMsg);
    } catch (e) {
      failed = e;
    }
    if (t) {
      const why = err ?? failed;
      if (t.interrupted || t.signal.aborted || (t.limitMsg && !failed)) t.resolve();
      else
        t.reject(
          new Error(
            `Claude Code exited without a result${why ? `: ${thrownText(why)}` : ''}${this.stderrTail ? `: ${this.stderrTail.trim().slice(-500)}` : ''}`,
          ),
        );
    }
    try {
      this.release();
    } catch {
      /* the session could not record that the process ended; there is nobody left to tell */
    }
    this.onClosed(this);
  }

  private handle(t: Turn, m: SDKMessage, sub: string | null): void {
    const { sink } = t;
    switch (m.type) {
      case 'stream_event': {
        if (sub) break;
        const ev = m.event;
        if (ev?.type === 'message_start') t.streamId = randomUUID();
        else if (ev?.type === 'content_block_delta' && t.streamId) {
          if (ev.delta?.type === 'text_delta') sink.delta(t.streamId, 'text', ev.delta.text);
          else if (ev.delta?.type === 'thinking_delta') sink.delta(t.streamId, 'thinking', ev.delta.thinking);
        }
        break;
      }
      case 'assistant': {
        if (sub) {
          subagentParts(m, sub, (p) => sink.tool(p));
          break;
        }
        if (m.message?.model) t.mainModel = m.message.model;
        if (m.message?.usage) t.lastMainUsage = m.message.usage;
        const parts: MessagePart[] = [];
        const tools: MessagePart[] = [];
        let text = '';
        for (const b of m.message?.content ?? []) {
          if (b.type === 'text') {
            parts.push({ type: 'text', text: b.text });
            text += b.text;
          } else if (b.type === 'thinking') parts.push({ type: 'thinking', text: b.thinking });
          else if (b.type === 'tool_use') tools.push({ type: 'tool_use', toolUseId: b.id, name: b.name, input: b.input });
        }
        if (m.error === 'rate_limit' || (m.error && looksLikeLimit(text))) t.limitMsg = text || 'Usage limit reached';
        else if (parts.length) sink.message(parts, m.message?.model ?? this.model, t.streamId ?? undefined);
        t.streamId = null;
        for (const p of tools) sink.tool(p);
        break;
      }
      case 'user': {
        if (sub) {
          subagentParts(m, sub, (p) => sink.tool(p));
          break;
        }
        const content = m.message?.content;
        if (Array.isArray(content))
          for (const b of content) {
            if (b.type === 'tool_result') sink.tool(toolResultPart(b));
          }
        break;
      }
      case 'rate_limit_event': {
        if (m.rate_limit_info) sink.rateLimit(m.rate_limit_info);
        if (m.rate_limit_info?.status === 'rejected') {
          const r = m.rate_limit_info.resetsAt;
          t.limitMsg = `Usage limit reached${r ? ` (resets ${new Date(r * 1000).toISOString()})` : ''}`;
        }
        break;
      }
    }
  }

  private finish(t: Turn, m: SDKResultMessage): void {
    const u: Partial<NonNullableUsage> = m.usage ?? {};
    t.sink.usage({
      ...this.costDelta(m.total_cost_usd),
      inputTokens: u.input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      ...contextOf(t.lastMainUsage ?? u, m.modelUsage, t.mainModel),
    });
    const errText: string = m.subtype === 'success' ? String(m.result ?? '') : (m.errors ?? []).join('; ') || m.subtype;
    if (m.is_error || m.subtype !== 'success') {
      if (t.limitMsg || looksLikeLimit(errText)) t.limitMsg = t.limitMsg ?? errText;
      else if (!t.interrupted && !t.signal.aborted) {
        t.reject(new Error(errText || 'Claude Code run failed'));
        // a refused fork leaves a process that loaded nothing: the next turn resumes in a new one
        if (errText.includes(RESUME_REJECTED)) this.close('it refused to go back to the earlier message');
        return;
      }
    }
    if (t.limitMsg && !t.signal.aborted) t.sink.limit(t.limitMsg);
    t.resolve();
  }
}

/** Also runs 'code' sessions of ollama profiles. With `input.host` the session keeps one Claude Code process between turns; without it, one-shot. */
type LiveSettings = { model?: string; permissionMode?: PermissionMode };

export class ClaudeRuntime implements Runtime {
  private procs = new Map<string, ClaudeProcess>();
  /** Settings changed while a session's process was still starting; the turn applies them once it is up. */
  private launching = new Map<string, LiveSettings>();
  private loadQuery: () => Promise<QueryFn>;
  private interruptGraceMs: number;

  /** `interruptGraceMs`: see INTERRUPT_GRACE_MS; tests shorten it. */
  constructor(loadQuery: () => Promise<QueryFn> = sdkQuery, { interruptGraceMs = INTERRUPT_GRACE_MS } = {}) {
    this.loadQuery = loadQuery;
    this.interruptGraceMs = interruptGraceMs;
  }

  private async launch(input: TurnInput, host: SessionHost, onClosed: (p: ClaudeProcess) => void): Promise<[ClaudeProcess, TurnInput]> {
    const late: LiveSettings = {};
    this.launching.set(input.sid, late);
    try {
      const p = await ClaudeProcess.launch(input, host, onClosed, this.loadQuery);
      p.interruptGraceMs = this.interruptGraceMs;
      return [p, { ...input, ...late }];
    } finally {
      if (this.launching.get(input.sid) === late) this.launching.delete(input.sid);
    }
  }

  async run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    if (!input.host) {
      const [p, current] = await this.launch(input, noopHost, () => {});
      try {
        await p.turn(current, sink, signal);
      } finally {
        p.close('its one turn is over');
      }
      return;
    }
    let p = this.procs.get(input.sid);
    // a fork is taken when Claude Code starts: a process that runs has the whole conversation in memory
    const why = p ? p.mustGo(input) : null;
    if (p && why) {
      p.close(why);
      p.release();
      this.procs.delete(input.sid);
      p = undefined;
    }
    let current = input;
    if (!p) {
      const onClosed = (x: ClaudeProcess) => {
        if (this.procs.get(input.sid) === x) this.procs.delete(input.sid);
      };
      // registered only once it runs: a start that failed must not leave an entry whose prompt queue nobody reads
      [p, current] = await this.launch(input, input.host, onClosed);
      this.procs.set(input.sid, p);
    }
    await p.turn(current, sink, signal);
  }

  inject(sid: string, prompt: string, images?: ImageData[], messageId?: string): boolean {
    return this.procs.get(sid)?.inject(prompt, images, messageId) ?? false;
  }
  async rewind(sid: string, messageId: string, dryRun: boolean) {
    const p = this.procs.get(sid);
    if (!p || p.closed) return { canRewind: false, error: 'Claude Code is not running for this session; send a message first' };
    return p.rewind(messageId, dryRun);
  }
  async mcp(sid: string) {
    const p = this.procs.get(sid);
    return p && !p.closed ? p.mcp() : null;
  }
  async commands(sid: string) {
    const p = this.procs.get(sid);
    return p && !p.closed ? p.commands().catch(() => null) : null;
  }
  async mcpToggle(sid: string, name: string, enabled: boolean) {
    const p = this.procs.get(sid);
    if (!p || p.closed) return false;
    return p.mcpToggle(name, enabled);
  }
  async configure(sid: string, c: LiveSettings): Promise<void> {
    const late = this.launching.get(sid);
    if (late) {
      if (c.model) late.model = c.model;
      if (c.permissionMode) late.permissionMode = c.permissionMode;
      return;
    }
    const p = this.procs.get(sid);
    if (p && !p.closed) await p.configure(c);
  }
  close(sid: string): void {
    this.procs.get(sid)?.close('asked to');
  }
  closeAll(): void {
    for (const p of this.procs.values()) p.close('the host stops');
  }
}
