// ChatGPT sessions run in OpenAI's Codex CLI (`codex app-server`). Codex keeps its own login in CODEX_HOME.
import type { ModelOption, PermissionMode } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { writeCodexMcp } from '../lib/codex-config.ts';
import { errText } from '../lib/errors.ts';
import { isRecord, num, str } from '../lib/guards.ts';
import { RpcError, RpcPeer } from '../lib/jsonrpc.ts';
import { PACKAGE_VERSION } from '../lib/package.ts';
import { agentCommand, PROTOCOL_ARGS, PROVIDERS } from '../lib/providers.ts';
import { type AgentConnection, AgentRuntime, TurnBuffer } from './agent-runtime.ts';
import { autoCompactAt, type CompactPolicy, compactCommand, type TurnInput, type TurnSink } from './runtime.ts';
import { editsInside } from './tool-paths.ts';
import { primePrompt } from './transfer.ts';

// Codex app-server messages come straight from the CLI, so the read* functions keep only the fields that have the expected type.
interface CodexAccountInfo {
  type?: string;
  email?: string;
  planType?: string;
}
/** `codexErrorInfo` is a plain code for the limit and login errors, an object for some others. */
interface CodexError {
  message?: string;
  codexErrorInfo?: unknown;
}
interface CodexItem {
  id?: string;
  type?: string;
  status?: string;
  text?: string; // agentMessage
  command?: string;
  cwd?: string;
  aggregatedOutput?: string;
  exitCode?: number; // commandExecution
  changes?: Record<string, unknown>[]; // fileChange
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown; // mcpToolCall
  query?: string; // webSearch
}
interface CodexTurn {
  status?: string;
  error: CodexError | null;
}

/** The `id` of the object under `key` in an answer (thread/start, turn/start); throws when the CLI left it out. */
function readId(answer: unknown, key: 'thread' | 'turn'): string {
  const holder = isRecord(answer) ? answer[key] : undefined;
  const id = isRecord(holder) ? str(holder.id) : undefined;
  if (!id) throw new Error(`the answer names no ${key}`);
  return id;
}

const readRateLimits = (answer: unknown): unknown => (isRecord(answer) ? answer.rateLimits : undefined);

function readAccount(answer: unknown): CodexAccountInfo | null {
  const a = isRecord(answer) ? answer.account : undefined;
  return isRecord(a) ? { type: str(a.type), email: str(a.email), planType: str(a.planType) } : null;
}

function readModels(answer: unknown): ModelOption[] {
  const data = isRecord(answer) && Array.isArray(answer.data) ? answer.data : [];
  return data.flatMap((m: unknown): ModelOption[] => {
    const id = isRecord(m) ? str(m.id) : undefined;
    if (!isRecord(m) || !id) return [];
    const description = str(m.description);
    return [
      {
        id: str(m.model) ?? id,
        label: str(m.displayName) ?? id,
        profileType: 'chatgpt',
        ...(description ? { description } : {}),
        ...(offersDaybreak(m.availableAccessPrograms) ? { daybreak: true } : {}),
      },
    ];
  });
}

/**
 * Whether the account may ask for Daybreak on a model, from its `availableAccessPrograms` in model/list: the programs it may
 * pick for a turn (`cyber`) and what OpenAI says of Daybreak for this account and model.
 */
function offersDaybreak(programs: unknown): boolean {
  if (!isRecord(programs) || !Array.isArray(programs.cyber) || !programs.cyber.includes(DAYBREAK)) return false;
  return programs.daybreakAvailability !== 'unavailableForModel' && programs.daybreakAvailability !== 'enrollmentRequired';
}

/** The cyber access program a turn asks for when Daybreak is on: `cyberAccessProgram` of turn/start (experimental API). */
const DAYBREAK = 'daybreakBlue';

function readError(v: unknown): CodexError | null {
  return isRecord(v) ? { message: str(v.message), codexErrorInfo: v.codexErrorInfo } : null;
}

function readItem(v: unknown): CodexItem | undefined {
  if (!isRecord(v)) return undefined;
  return {
    id: str(v.id),
    type: str(v.type),
    status: str(v.status),
    text: str(v.text),
    command: str(v.command),
    cwd: str(v.cwd),
    aggregatedOutput: str(v.aggregatedOutput),
    exitCode: num(v.exitCode),
    changes: Array.isArray(v.changes) ? v.changes.filter(isRecord) : undefined,
    server: str(v.server),
    tool: str(v.tool),
    arguments: v.arguments,
    result: v.result,
    error: v.error,
    query: str(v.query),
  };
}

function readTurn(v: unknown): CodexTurn | undefined {
  return isRecord(v) ? { status: str(v.status), error: readError(v.error) } : undefined;
}

/** Turn errors that mean "out of allowance" rather than "something broke". */
/** vLLM's answer to a developer message on /v1/responses (0.19); Codex sends its instructions as one. */
const ROLE_REFUSED = /unexpected message role/i;
const LIMIT_ERRORS = new Set([
  'usageLimitExceeded',
  'rateLimitExceeded',
  'sessionBudgetExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
]);

function codexPolicy(mode: PermissionMode): { approvalPolicy: string; sandbox: string; sandboxPolicy: Record<string, unknown> } {
  const readOnly = { type: 'readOnly', networkAccess: false };
  const workspaceWrite = {
    type: 'workspaceWrite',
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
  switch (mode) {
    case 'plan':
      return { approvalPolicy: 'never', sandbox: 'read-only', sandboxPolicy: readOnly };
    // untrusted asks for every command Codex does not know to be read-only, and for every edit; ezAI answers the edits itself
    case 'accept-edits':
      return { approvalPolicy: 'untrusted', sandbox: 'workspace-write', sandboxPolicy: workspaceWrite };
    case 'bypass':
      return { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } };
    default:
      return { approvalPolicy: 'untrusted', sandbox: 'read-only', sandboxPolicy: readOnly };
  }
}

function codexLimitInfo(
  snapshot: unknown,
): { unifiedWindows: Record<string, { utilization: number | null; resetsAt: number | null; status: string }> } | null {
  if (!isRecord(snapshot)) return null;
  const windows: Record<string, { utilization: number | null; resetsAt: number | null; status: string }> = {};
  for (const slot of ['primary', 'secondary']) {
    const w = snapshot[slot];
    if (!isRecord(w)) continue;
    const key = w.windowDurationMins === 300 ? 'five_hour' : w.windowDurationMins === 10080 ? 'seven_day' : slot;
    const used = num(w.usedPercent);
    const utilization = used === undefined ? null : Math.min(1, Math.max(0, used / 100));
    windows[key] = {
      utilization,
      resetsAt: num(w.resetsAt) ?? null,
      status: snapshot.rateLimitReachedType && utilization === 1 ? 'rejected' : 'allowed',
    };
  }
  return Object.keys(windows).length ? { unifiedWindows: windows } : null;
}

/**
 * `-c` overrides that switch skills off: Codex reads ~/.agents/skills (ezAI's default skills folder) on its own, so a skill that
 * is off or meant for other accounts has to be named. A path selector matches the skill's real path, through any link.
 */
export function codexSkillArgs(off: string[] | undefined): string[] {
  if (!off?.length) return [];
  return ['-c', `skills.config=[${off.map((p) => `{path=${JSON.stringify(p)},enabled=false}`).join(',')}]`];
}

/**
 * The thread's compaction settings. Codex compacts on its own once the context passes its limit, and does not know the window
 * of a model on another provider, so it would compact too late or not at all: both are set when ezAI knows the window. Off
 * is a limit no conversation reaches.
 */
export function codexCompactConfig(p: CompactPolicy): Record<string, number> {
  const window: Record<string, number> = p.window ? { model_context_window: p.window } : {};
  if (!p.auto) return { ...window, model_auto_compact_token_limit: Number.MAX_SAFE_INTEGER };
  const at = autoCompactAt(p);
  return at === undefined ? {} : { ...window, model_auto_compact_token_limit: at };
}

export async function openCodex(
  env: Record<string, string>,
  handlers: ConstructorParameters<typeof RpcPeer>[1],
  cwd?: string,
  extraArgs: string[] = [],
  experimental = false,
): Promise<RpcPeer> {
  const cmd = agentCommand('chatgpt', env.PATH);
  if (!cmd) throw new ProtoErr('unavailable', `Codex CLI is not installed (run: ${PROVIDERS.chatgpt.install})`);
  const peer = new RpcPeer(
    { command: cmd.command, args: [...cmd.args, ...extraArgs, ...PROTOCOL_ARGS.chatgpt], env, cwd, jsonrpc: false },
    handlers,
  );
  try {
    await peer.request('initialize', {
      clientInfo: { name: 'ezai', title: 'ezAI', version: PACKAGE_VERSION },
      ...(experimental ? { capabilities: { experimentalApi: true } } : {}),
    });
    peer.notify('initialized');
  } catch (e) {
    peer.close();
    throw e;
  }
  return peer;
}

export async function codexModels(env: Record<string, string>): Promise<ModelOption[]> {
  const peer = await openCodex(env, {});
  try {
    return readModels(await peer.request('model/list', { limit: 50, includeHidden: false }));
  } finally {
    peer.close();
  }
}

/** Signed-in account (null when signed out) plus the latest limit windows. */
export async function codexAccount(
  env: Record<string, string>,
): Promise<{ account: CodexAccountInfo | null; limits: ReturnType<typeof codexLimitInfo> }> {
  const peer = await openCodex(env, {});
  try {
    const account = readAccount(await peer.request('account/read', { refreshToken: false }));
    let limits: ReturnType<typeof codexLimitInfo> = null;
    if (account) limits = codexLimitInfo(readRateLimits(await peer.request('account/rateLimits/read').catch(() => null)));
    return { account, limits };
  } finally {
    peer.close();
  }
}

interface Turn {
  sink: TurnSink;
  mode: PermissionMode;
  cwd: string | null;
  buffer: TurnBuffer;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; context?: { used: number; window: number } } | null;
  failure: CodexError | null;
  /** Started with /compact: the compaction it reports is the user's, not Codex's own. */
  compacting: boolean;
  done(error?: Error): void;
}

class CodexConnection implements AgentConnection {
  private peer!: RpcPeer;
  private threadId = '';
  private turnId: string | null = null;
  /** A stop that came while turn/start was on its way: the turn is interrupted as soon as its id is known. */
  private stopPending = false;
  private cur: Turn | null = null;
  private items = new Map<string, CodexItem>();
  private fresh = false;
  private model: string | null = null;
  /** With Daybreak on: the models that offer it, and the model of the thread when the session leaves it to Codex. */
  private daybreak: { models: Set<string>; threadModel: string | null } | null = null;

  get closed(): boolean {
    return this.peer.closed;
  }

  async open(input: TurnInput, sink: TurnSink): Promise<void> {
    const env = await input.env();
    // the user's MCP servers go into the account's config.toml before Codex reads it; their secrets only into Codex's env
    const mcpEnv = input.mcpServers && env.CODEX_HOME ? writeCodexMcp(env.CODEX_HOME, await input.mcpServers()) : {};
    this.peer = await openCodex(
      { ...env, ...mcpEnv },
      {
        notification: (method, params) => this.onNotification(method, params),
        request: (method, params) => this.onRequest(method, params),
        exit: (error) => this.cur?.done(error),
      },
      input.cwd ?? undefined,
      codexSkillArgs(input.skillsOff),
      !!input.daybreak,
    );
    const policy = codexPolicy(input.permissionMode);
    const params = {
      cwd: input.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
      ...(input.model && input.model !== 'default' ? { model: input.model } : {}),
      // developer instructions of the thread; resume takes them as well, so a changed memory reaches a resumed thread
      ...(input.memory ? { developerInstructions: input.memory } : {}),
      ...(input.compact ? { config: codexCompactConfig(input.compact) } : {}),
    };
    // the answer of thread/start or thread/resume, which names the thread's model
    let thread: unknown = null;
    try {
      if (input.sdkSessionId) {
        try {
          thread = await this.peer.request('thread/resume', { threadId: input.sdkSessionId, excludeTurns: true, ...params });
          this.threadId = input.sdkSessionId;
        } catch (e) {
          if (!(e instanceof RpcError)) throw e;
        }
      }
      if (!this.threadId) {
        thread = await this.peer.request('thread/start', { ...params, serviceName: 'ezai' });
        this.threadId = readId(thread, 'thread');
        this.fresh = true;
      }
      // after the thread is settled: a model list that fails must not start a new thread in place of the old one
      await this.daybreakFor(input, thread);
    } catch (e) {
      this.close();
      throw new ProtoErr('unavailable', `Codex: ${errText(e)}`);
    }
    sink.sdkSession(this.threadId);
    // best effort: show the subscription windows straight away
    void this.peer
      .request('account/rateLimits/read')
      .then((r) => {
        const info = codexLimitInfo(readRateLimits(r));
        if (info) sink.rateLimit(info);
      })
      .catch(() => {});
  }

  /**
   * With Daybreak on, which models offer it (model/list) and which model the thread runs: a model without Daybreak refuses a
   * turn that asks for it (HTTP 403), so a turn asks only where it may.
   */
  private async daybreakFor(input: TurnInput, thread: unknown): Promise<void> {
    if (!input.daybreak) return;
    // a list Codex cannot give leaves Daybreak off for this process: the session itself works as without it
    const list = await this.peer.request('model/list', { limit: 50, includeHidden: false }).catch((e) => {
      if (e instanceof RpcError) return null;
      throw e;
    });
    const models = new Set(
      readModels(list)
        .filter((m) => m.daybreak)
        .map((m) => m.id),
    );
    this.daybreak = { models, threadModel: isRecord(thread) ? (str(thread.model) ?? null) : null };
  }

  /** `cyberAccessProgram` of this turn: Daybreak when it is on and the turn's model offers it; else Codex decides. */
  private cyberProgram(input: TurnInput): { cyberAccessProgram: string } | Record<string, never> {
    const model = this.model ?? this.daybreak?.threadModel;
    return input.daybreak && model && this.daybreak?.models.has(model) ? { cyberAccessProgram: DAYBREAK } : {};
  }

  async turn(input: TurnInput, sink: TurnSink, _signal: AbortSignal): Promise<void> {
    const prompt = this.fresh ? primePrompt(input.history, input.prompt) : input.prompt;
    this.fresh = false;
    this.model = input.model !== 'default' ? input.model : null;
    const policy = codexPolicy(input.permissionMode);
    let done!: (error?: Error) => void;
    const finished = new Promise<void>((resolve, reject) => {
      done = (error) => (error ? reject(error) : resolve());
    });
    finished.catch(() => {});
    const compacting = compactCommand(input.prompt) !== null;
    this.cur = {
      sink,
      mode: input.permissionMode,
      cwd: input.cwd,
      buffer: new TurnBuffer(sink),
      usage: null,
      failure: null,
      compacting,
      done,
    };
    this.stopPending = false;
    try {
      if (compacting) {
        // Codex runs the compaction as a turn of its own; its id comes with turn/started
        await this.peer.request('thread/compact/start', { threadId: this.threadId });
        await finished;
        return;
      }
      const started = await this.peer.request('turn/start', {
        threadId: this.threadId,
        input: [{ type: 'text', text: prompt }],
        approvalPolicy: policy.approvalPolicy,
        sandboxPolicy: policy.sandboxPolicy,
        ...(this.model ? { model: this.model } : {}),
        ...(input.effort && input.effort !== 'default' ? { effort: input.effort === 'max' ? 'xhigh' : input.effort } : {}),
        ...this.cyberProgram(input),
      });
      this.turnId = readId(started, 'turn');
      if (this.stopPending) this.interrupt();
      await finished;
    } finally {
      this.cur = null;
      this.turnId = null;
      this.stopPending = false;
      this.items.clear();
    }
  }

  interrupt(): void {
    if (this.turnId) this.peer.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
    else if (this.cur) this.stopPending = true;
  }

  close(): void {
    this.peer?.close();
  }

  private flush(t: Turn): void {
    t.buffer.flush(this.model ?? undefined);
  }

  private onNotification(method: string, params: unknown): void {
    const p = isRecord(params) ? params : {};
    const t = this.cur;
    if (method === 'account/rateLimits/updated') {
      const info = codexLimitInfo(p.rateLimits);
      if (info && t) t.sink.rateLimit(info);
      return;
    }
    if (!t) return;
    switch (method) {
      case 'item/agentMessage/delta':
        t.buffer.append('text', str(p.delta) ?? '');
        break;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        t.buffer.append('thinking', str(p.delta) ?? '');
        break;
      case 'item/started':
        this.onItemStarted(t, readItem(p.item));
        break;
      case 'item/completed':
        this.onItemCompleted(t, readItem(p.item));
        break;
      case 'thread/tokenUsage/updated': {
        const usage = isRecord(p.tokenUsage) ? p.tokenUsage : {};
        const last = usage.last;
        if (!isRecord(last)) break;
        const u = t.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        const cached = num(last.cachedInputTokens) ?? 0;
        u.input += Math.max(0, (num(last.inputTokens) ?? 0) - cached);
        u.output += num(last.outputTokens) ?? 0;
        u.cacheRead += cached;
        u.cacheWrite += num(last.cacheWriteInputTokens) ?? 0;
        const window = num(usage.modelContextWindow);
        if (window) u.context = { used: num(last.totalTokens) ?? 0, window };
        t.usage = u;
        break;
      }
      case 'error':
        // without an `error` member the notification is the error itself
        if (!p.willRetry) t.failure = readError(p.error) ?? readError(p);
        break;
      case 'turn/started': {
        const id = isRecord(p.turn) ? str(p.turn.id) : undefined;
        if (id && !this.turnId) {
          this.turnId = id;
          if (this.stopPending) this.interrupt();
        }
        break;
      }
      case 'turn/completed':
        this.onTurnCompleted(t, readTurn(p.turn));
        break;
    }
  }

  private onItemStarted(t: Turn, item: CodexItem | undefined): void {
    if (!item?.id) return;
    this.items.set(item.id, item);
    if (item.type === 'contextCompaction') {
      this.flush(t);
      t.sink.compacting?.();
      return;
    }
    const call = toolCall(item);
    if (!call) return;
    this.flush(t);
    t.sink.tool({ type: 'tool_use', toolUseId: item.id, name: call.name, input: call.input });
  }

  private onItemCompleted(t: Turn, item: CodexItem | undefined): void {
    if (!item?.id) return;
    this.items.set(item.id, item);
    if (item.type === 'agentMessage') {
      if (item.text !== undefined) t.buffer.setText(item.text);
      this.flush(t);
      return;
    }
    if (item.type === 'contextCompaction') {
      this.flush(t);
      t.sink.compacted?.({ auto: !t.compacting });
      return;
    }
    const call = toolCall(item);
    if (!call) return;
    t.sink.tool({
      type: 'tool_result',
      toolUseId: item.id,
      content: call.result,
      ...(item.status === 'failed' || item.status === 'declined' || (item.exitCode ?? 0) !== 0 ? { isError: true } : {}),
    });
  }

  private onTurnCompleted(t: Turn, turn: CodexTurn | undefined): void {
    this.flush(t);
    if (t.usage) {
      t.sink.usage({
        inputTokens: t.usage.input,
        outputTokens: t.usage.output,
        cacheReadTokens: t.usage.cacheRead,
        cacheWriteTokens: t.usage.cacheWrite,
        ...(t.usage.context ? { context: t.usage.context } : {}),
      });
    }
    if (turn?.status !== 'failed') {
      t.done();
      return;
    }
    const error: CodexError = turn.error ?? t.failure ?? {};
    const code = typeof error.codexErrorInfo === 'string' ? error.codexErrorInfo : '';
    const message = error.message ?? 'the turn failed';
    if (LIMIT_ERRORS.has(code)) {
      t.sink.limit(message);
      t.done();
      return;
    }
    t.done(
      new ProtoErr(
        'unavailable',
        error.codexErrorInfo === 'unauthorized'
          ? 'Codex was refused (unauthorized): sign in again or check the API key under Accounts'
          : ROLE_REFUSED.test(message)
            ? `The model server refused Codex's instructions (${message.trim()}): its Responses API takes no developer messages. Under Accounts, Manage, test the code engine again to move code sessions to Claude Code, or use a chat session.`
            : message,
      ),
    );
  }

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    const p = isRecord(params) ? params : {};
    const t = this.cur;
    if (method === 'mcpServer/elicitation/request') return this.onElicitation(t, p);
    const command = method === 'item/commandExecution/requestApproval';
    if (!command && method !== 'item/fileChange/requestApproval') throw new RpcError(-32601, `ezAI does not support ${method}`);
    if (!t) return { decision: 'decline' };
    const item = this.items.get(str(p.itemId) ?? '');
    if (!command && t.mode === 'accept-edits' && editsInside({ changes: item?.changes }, t.cwd)) return { decision: 'accept' };
    const cwd = str(p.cwd);
    const reason = str(p.reason);
    const request = command
      ? {
          tool: 'Bash',
          input: {
            command: str(p.command) ?? item?.command ?? '',
            ...(cwd ? { cwd } : {}),
            ...(reason ? { description: reason } : {}),
          },
        }
      : { tool: 'Edit', input: { changes: item?.changes ?? [], ...(reason ? { description: reason } : {}) } };
    const decision = await t.sink.approval(request);
    // "for this session" is a rule ezAI keeps itself: Codex would remember more than that rule covers
    return { decision: decision.allow ? 'accept' : 'decline' };
  }

  /**
   * Codex asks to approve an MCP tool call (`default_tools_approval_mode = "prompt"`, see lib/codex-config.ts) as an elicitation
   * marked in `_meta`. It goes through ezAI's approval as `mcp__<server>__<tool>`, so allow rules apply. Other elicitations
   * (a server asking the user for input) are declined: ezAI has no form for them.
   */
  private async onElicitation(t: Turn | null, p: Record<string, unknown>): Promise<unknown> {
    const decline = { action: 'decline', content: null };
    const meta = isRecord(p._meta) ? p._meta : {};
    if (!t || meta.codex_approval_kind !== MCP_APPROVAL) return decline;
    const server = str(p.serverName) ?? str(meta.server_name) ?? '';
    // the call is the newest MCP item of this server that has not ended; _meta may name it as well
    const item = [...this.items.values()]
      .reverse()
      .find((i) => i.type === 'mcpToolCall' && i.server === server && i.status !== 'completed' && i.status !== 'failed');
    const tool = str(meta.tool_name) ?? str(meta.toolName) ?? item?.tool ?? 'tool';
    const input = meta.tool_params ?? meta.arguments ?? item?.arguments ?? {};
    const decision = await t.sink.approval({ tool: `mcp__${server}__${tool}`, input });
    return decision.allow ? { action: 'accept', content: {} } : decline;
  }
}

/** The `_meta` Codex puts on the elicitation that asks to approve an MCP tool call. */
const MCP_APPROVAL = 'mcp_tool_call';

function toolCall(item: CodexItem | undefined): { name: string; input: unknown; result: string } | null {
  switch (item?.type) {
    case 'commandExecution':
      return { name: 'Bash', input: { command: item.command, cwd: item.cwd }, result: item.aggregatedOutput ?? '' };
    case 'fileChange':
      return { name: 'Edit', input: { changes: item.changes }, result: (item.changes ?? []).map((c) => str(c.path) ?? '').join('\n') };
    case 'mcpToolCall':
      return {
        name: `mcp__${item.server}__${item.tool}`,
        input: item.arguments,
        result: item.error ? JSON.stringify(item.error) : JSON.stringify(item.result ?? ''),
      };
    case 'webSearch':
      return { name: 'WebSearch', input: { query: item.query }, result: '' };
    default:
      return null;
  }
}

export function createCodexRuntime(): AgentRuntime {
  return new AgentRuntime(async (input, sink) => {
    const conn = new CodexConnection();
    await conn.open(input, sink);
    return conn;
  });
}
