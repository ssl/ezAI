// Google sessions run in the Antigravity CLI over the Agent Client Protocol (`agy acp`); its login stays with the CLI.
import { isAbsolute } from 'node:path';
import type { PermissionMode } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { errText } from '../lib/errors.ts';
import { isRecord, num, str } from '../lib/guards.ts';
import { RpcError, RpcPeer } from '../lib/jsonrpc.ts';
import type { McpLaunch } from '../lib/mcp-client.ts';
import { PACKAGE_VERSION } from '../lib/package.ts';
import { agentCommand, PROTOCOL_ARGS, PROVIDERS } from '../lib/providers.ts';
import { type AgentConnection, AgentRuntime, TurnBuffer } from './agent-runtime.ts';
import { looksLikeLimit } from './claude-sdk-mapping.ts';
import type { TurnInput, TurnSink } from './runtime.ts';
import { editsInside, filesInside, toolFilePaths } from './tool-paths.ts';
import { primePrompt } from './transfer.ts';

// ACP messages come straight from the CLI, so the read* functions keep only the fields that have the expected type.
export interface AcpInit {
  authMethods: { id: string; type?: string }[];
  /** What the agent can do, as far as ezAI asks: resume or load an earlier session, forget its login, reach MCP servers over HTTP or SSE. */
  can: { resume: boolean; load: boolean; logout: boolean; mcpHttp: boolean; mcpSse: boolean };
}
interface AcpModelOption {
  id: string;
  current: string;
  choices: { value: string; name?: string }[];
}
interface AcpContent {
  type?: string;
  text?: string;
  path?: string;
  newText?: string;
}
interface AcpToolCall {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: AcpContent[];
  /** The files the call touches, as the agent reports them. */
  locations?: string[];
}
type AcpUpdate =
  | { sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk'; text: string }
  | { sessionUpdate: 'tool_call' | 'tool_call_update'; call: AcpToolCall }
  | { sessionUpdate: 'usage_update'; used: number; size: number };
interface AcpPermissionRequest {
  toolCall?: AcpToolCall;
  options: { optionId: string; kind: string }[];
}

const records = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);

function readInit(v: unknown): AcpInit {
  const init = isRecord(v) ? v : {};
  const caps = isRecord(init.agentCapabilities) ? init.agentCapabilities : {};
  const session = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
  const auth = isRecord(caps.auth) ? caps.auth : {};
  const mcp = isRecord(caps.mcpCapabilities) ? caps.mcpCapabilities : {};
  return {
    authMethods: records(init.authMethods).flatMap((m) => {
      const id = str(m.id);
      return id ? [{ id, type: str(m.type) }] : [];
    }),
    can: { resume: !!session.resume, load: !!caps.loadSession, logout: !!auth.logout, mcpHttp: !!mcp.http, mcpSse: !!mcp.sse },
  };
}

/** The model picker among the config options of a session/new, session/load or session/resume answer. */
function readModelOption(answer: unknown): AcpModelOption | null {
  for (const o of records(isRecord(answer) ? answer.configOptions : undefined)) {
    const id = str(o.id);
    if (!id || o.category !== 'model' || o.type !== 'select') continue;
    // choices come flat or in groups
    const choices = records(o.options)
      .flatMap((c) => (Array.isArray(c.options) ? records(c.options) : [c]))
      .flatMap((c) => {
        const value = str(c.value);
        return value ? [{ value, name: str(c.name) }] : [];
      });
    return { id, current: str(o.currentValue) ?? '', choices };
  }
  return null;
}

function readToolCall(v: unknown): AcpToolCall | undefined {
  if (!isRecord(v)) return undefined;
  const toolCallId = str(v.toolCallId);
  if (!toolCallId) return undefined;
  return {
    toolCallId,
    title: str(v.title),
    kind: str(v.kind),
    status: str(v.status),
    rawInput: v.rawInput,
    rawOutput: v.rawOutput,
    content: Array.isArray(v.content)
      ? records(v.content).map((c) => ({
          type: str(c.type),
          text: isRecord(c.content) ? str(c.content.text) : undefined,
          path: str(c.path),
          newText: str(c.newText),
        }))
      : undefined,
    locations: Array.isArray(v.locations) ? records(v.locations).flatMap((l) => str(l.path) ?? []) : undefined,
  };
}

/** The `update` of a session/update notification; undefined for kinds ezAI does not read and for broken ones. */
function readUpdate(params: unknown): AcpUpdate | undefined {
  const u = isRecord(params) ? params.update : undefined;
  if (!isRecord(u)) return undefined;
  switch (u.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return { sessionUpdate: u.sessionUpdate, text: (isRecord(u.content) ? str(u.content.text) : undefined) ?? '' };
    case 'tool_call':
    case 'tool_call_update': {
      const call = readToolCall(u);
      return call ? { sessionUpdate: u.sessionUpdate, call } : undefined;
    }
    case 'usage_update':
      return { sessionUpdate: 'usage_update', used: num(u.used) ?? 0, size: num(u.size) ?? 0 };
    default:
      return undefined;
  }
}

function readPermissionRequest(params: unknown): AcpPermissionRequest {
  const p = isRecord(params) ? params : {};
  return {
    toolCall: readToolCall(p.toolCall),
    options: records(p.options).flatMap((o) => {
      const optionId = str(o.optionId);
      const kind = str(o.kind);
      return optionId && kind ? [{ optionId, kind }] : [];
    }),
  };
}

const AUTH_REQUIRED = -32000;
/** Tool kinds that only read files: in plan they run unasked inside the working folder. */
const READS = new Set(['read', 'search']);
/** Tool kinds plan leaves to the user: a fetch can carry what a read found. */
const PLAN_ASKS = new Set(['read', 'search', 'fetch']);
const TOOL_NAMES: Record<string, string> = {
  read: 'Read',
  edit: 'Edit',
  delete: 'Delete',
  move: 'Move',
  search: 'Grep',
  execute: 'Bash',
  fetch: 'WebFetch',
};

export async function openAcp(
  env: Record<string, string>,
  handlers: ConstructorParameters<typeof RpcPeer>[1],
  cwd?: string,
): Promise<{ peer: RpcPeer; init: AcpInit }> {
  const cmd = agentCommand('google', env.PATH);
  if (!cmd) throw new ProtoErr('unavailable', `Antigravity CLI is not installed (run: ${PROVIDERS.google.install})`);
  const peer = new RpcPeer({ command: cmd.command, args: [...cmd.args, ...PROTOCOL_ARGS.google], env, cwd, jsonrpc: true }, handlers);
  try {
    const init = await peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'ezai', title: 'ezAI', version: PACKAGE_VERSION },
    });
    return { peer, init: readInit(init) };
  } catch (e) {
    peer.close();
    throw e;
  }
}

/** The CLI can only open a session when it is signed in. */
export async function acpSignedIn(env: Record<string, string>, cwd: string): Promise<boolean> {
  const { peer } = await openAcp(env, {}, cwd);
  try {
    await peer.request('session/new', { cwd, mcpServers: [] });
    return true;
  } catch (e) {
    if (e instanceof RpcError && e.code === AUTH_REQUIRED) return false;
    throw e;
  } finally {
    peer.close();
  }
}

function contentText(content: AcpContent[] | undefined): string {
  return (content ?? [])
    .map((c) => (c.type === 'content' ? (c.text ?? '') : c.type === 'diff' ? `${c.path}\n${c.newText ?? ''}` : ''))
    .join('\n')
    .trim();
}

interface Turn {
  sink: TurnSink;
  signal: AbortSignal;
  mode: PermissionMode;
  cwd: string | null;
  /** The folder of the files the user sent along. */
  attachments: string | null;
  buffer: TurnBuffer;
  context?: { used: number; window: number };
  /** What the agent has said about each tool call so far; a permission request may carry only the id. */
  calls: Map<string, AcpToolCall>;
}

/** Absent and null fields change nothing. */
function mergeCall(known: AcpToolCall | undefined, update: AcpToolCall): AcpToolCall {
  return {
    toolCallId: update.toolCallId,
    title: update.title ?? known?.title,
    kind: update.kind ?? known?.kind,
    status: update.status ?? known?.status,
    rawInput: update.rawInput ?? known?.rawInput,
    rawOutput: update.rawOutput ?? known?.rawOutput,
    content: update.content ?? known?.content,
    locations: update.locations ?? known?.locations,
  };
}

/** Every file a call names passes `inside`; false when it names none, or when its input has a shape whose files cannot be read. */
function callInside(call: AcpToolCall, inside: (input: unknown) => boolean): boolean {
  const named = call.rawInput == null ? [] : toolFilePaths(call.rawInput);
  if (!named) return false;
  const paths = [
    ...named,
    ...(call.locations ?? []),
    ...(call.content ?? []).flatMap((c) => (c.type === 'diff' && c.path ? [c.path] : [])),
  ];
  return paths.length > 0 && paths.every((p) => inside({ path: p }));
}

/** Names the files the user sent along by their absolute paths: a relative one is in the agent's own folder. */
const inAttachments = (input: unknown, dir: string | null): boolean =>
  !!toolFilePaths(input)?.every((p) => isAbsolute(p)) && filesInside(input, dir);

/** The user's MCP servers as session/new takes them. Every agent runs stdio servers; HTTP and SSE only one that says it can. */
export function acpMcpServers(list: McpLaunch[], can: Pick<AcpInit['can'], 'mcpHttp' | 'mcpSse'>): unknown[] {
  const pairs = (m: Record<string, string>) => Object.entries(m).map(([name, value]) => ({ name, value }));
  return list.flatMap((s): object[] => {
    if (s.transport === 'stdio') return [{ name: s.name, command: s.command, args: s.args, env: pairs(s.env) }];
    if (s.transport === 'http' ? !can.mcpHttp : !can.mcpSse) return [];
    return [{ type: s.transport, name: s.name, url: s.url, headers: pairs(s.headers) }];
  });
}

/** The memory in front of the user's message, delimited so the agent can tell the two apart. */
export function memoryPrompt(memory: string, prompt: string): string {
  return `<ezai-memory>\n${memory}\n</ezai-memory>\n\n${prompt}`;
}

class AcpConnection implements AgentConnection {
  private peer!: RpcPeer;
  private sessionId = '';
  private cur: Turn | null = null;
  private fresh = false;
  /** The first prompt of this process went out. */
  private prompted = false;
  private modelOption: AcpModelOption | null = null;
  /** A mode set while no turn was running here: newer than the one the next turn was started with. */
  private nextMode: PermissionMode | null = null;

  get closed(): boolean {
    return this.peer.closed;
  }

  async open(input: TurnInput, sink: TurnSink): Promise<void> {
    const cwd = input.cwd ?? input.configDir;
    const { peer, init } = await openAcp(
      await input.env(),
      {
        notification: (method, params) => {
          if (method === 'session/update') this.onUpdate(readUpdate(params));
        },
        request: (method, params) => this.onRequest(method, readPermissionRequest(params)),
      },
      cwd,
    );
    this.peer = peer;
    try {
      const mcpServers = input.mcpServers ? acpMcpServers(await input.mcpServers(), init.can) : [];
      let setup: unknown = null;
      if (input.sdkSessionId && (init.can.resume || init.can.load)) {
        try {
          // no turn is active yet, so a replayed history is ignored
          setup = await peer.request(init.can.resume ? 'session/resume' : 'session/load', {
            sessionId: input.sdkSessionId,
            cwd,
            mcpServers,
          });
          this.sessionId = input.sdkSessionId;
        } catch (e) {
          if (!(e instanceof RpcError) || e.code === AUTH_REQUIRED) throw e;
        }
      }
      if (!this.sessionId) {
        setup = await peer.request('session/new', { cwd, mcpServers });
        const sessionId = isRecord(setup) ? str(setup.sessionId) : undefined;
        if (!sessionId) throw new Error('the answer to session/new names no session');
        this.sessionId = sessionId;
        this.fresh = true;
      }
      this.modelOption = readModelOption(setup);
      // ACP only lists models per session: pass them on so the picker of this account can show them
      if (this.modelOption)
        sink.models(this.modelOption.choices.map((c) => ({ id: c.value, label: c.name ?? c.value, profileType: 'google' as const })));
    } catch (e) {
      this.close();
      if (e instanceof RpcError && e.code === AUTH_REQUIRED)
        throw new ProtoErr('unavailable', 'Google login required: sign in again under Accounts');
      throw new ProtoErr('unavailable', `Antigravity: ${errText(e)}`);
    }
    sink.sdkSession(this.sessionId);
  }

  async turn(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    const primed = this.fresh ? primePrompt(input.history, input.prompt) : input.prompt;
    // ACP has no system instructions: the first prompt of each process carries the memory
    const prompt = !this.prompted && input.memory ? memoryPrompt(input.memory, primed) : primed;
    this.prompted = true;
    this.fresh = false;
    const model = this.modelOption;
    if (model && input.model !== 'default' && input.model !== model.current && model.choices.some((c) => c.value === input.model)) {
      await this.peer.request('session/set_config_option', { sessionId: this.sessionId, configId: model.id, value: input.model });
      model.current = input.model;
    }
    const t: Turn = {
      sink,
      signal,
      mode: this.nextMode ?? input.permissionMode,
      cwd: input.cwd,
      attachments: input.attachments ?? null,
      buffer: new TurnBuffer(sink),
      calls: new Map(),
    };
    this.nextMode = null;
    this.cur = t;
    try {
      const result = await this.peer.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: prompt }] }, 0);
      t.buffer.flush();
      sink.usage({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        ...(t.context ? { context: t.context } : {}),
      });
      if (isRecord(result) && result.stopReason === 'refusal') throw new ProtoErr('unavailable', 'the model declined this request');
    } catch (e) {
      t.buffer.flush();
      if (!(e instanceof ProtoErr) && looksLikeLimit(errText(e))) {
        sink.limit(errText(e));
        return;
      }
      throw e;
    } finally {
      this.cur = null;
    }
  }

  interrupt(): void {
    this.peer.notify('session/cancel', { sessionId: this.sessionId });
  }

  /** ezAI answers the permission requests itself, so a new mode holds from the next request of the running turn. */
  configure(c: { permissionMode?: PermissionMode }): void {
    if (!c.permissionMode) return;
    if (this.cur) this.cur.mode = c.permissionMode;
    else this.nextMode = c.permissionMode;
  }

  close(): void {
    this.peer?.close();
  }

  private onUpdate(u: AcpUpdate | undefined): void {
    const t = this.cur;
    if (!t || !u) return;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        t.buffer.append('text', u.text);
        break;
      case 'agent_thought_chunk':
        t.buffer.append('thinking', u.text);
        break;
      case 'tool_call':
      case 'tool_call_update': {
        const call = u.call;
        const known = t.calls.get(call.toolCallId);
        t.calls.set(call.toolCallId, mergeCall(known, call));
        if (!known) {
          t.buffer.flush();
          t.sink.tool({
            type: 'tool_use',
            toolUseId: call.toolCallId,
            name: TOOL_NAMES[call.kind ?? ''] ?? call.title ?? 'Tool',
            input: call.rawInput ?? { description: call.title ?? '' },
          });
        }
        if (call.status === 'completed' || call.status === 'failed') {
          const raw =
            call.rawOutput === undefined ? '' : typeof call.rawOutput === 'string' ? call.rawOutput : JSON.stringify(call.rawOutput);
          t.sink.tool({
            type: 'tool_result',
            toolUseId: call.toolCallId,
            content: contentText(call.content) || raw,
            ...(call.status === 'failed' ? { isError: true } : {}),
          });
        }
        break;
      }
      case 'usage_update':
        if (u.size) t.context = { used: u.used, window: u.size };
        break;
    }
  }

  private async onRequest(method: string, p: AcpPermissionRequest): Promise<unknown> {
    if (method !== 'session/request_permission') throw new RpcError(-32601, `ezAI does not support ${method}`);
    const t = this.cur;
    const options = p.options;
    // the agent never gets a lasting allow, also not in bypass: it would keep it after a switch back to ask, where ezAI no longer hears of that kind of call
    const select = (kind: string, fallback?: string) => {
      const found = options.find((o) => o.kind === kind) ?? (fallback ? options.find((o) => o.kind === fallback) : undefined);
      return { outcome: found ? { outcome: 'selected', optionId: found.optionId } : { outcome: 'cancelled' } };
    };
    if (!t || t.signal.aborted) return { outcome: { outcome: 'cancelled' } };
    const call = p.toolCall ? mergeCall(t.calls.get(p.toolCall.toolCallId), p.toolCall) : undefined;
    if (t.mode === 'bypass') return select('allow_once');
    const callKind = call?.kind ?? '';
    // the user sent those files to be read
    if (call && callKind === 'read' && callInside(call, (i) => inAttachments(i, t.attachments))) return select('allow_once');
    if (t.mode === 'plan') {
      if (callKind === 'think' || (call && READS.has(callKind) && callInside(call, (i) => filesInside(i, t.cwd))))
        return select('allow_once');
      if (!PLAN_ASKS.has(callKind)) return select('reject_once', 'reject_always');
    }
    if (t.mode === 'accept-edits' && call && callKind === 'edit' && callInside(call, (i) => editsInside(i, t.cwd)))
      return select('allow_once');
    const decision = await t.sink.approval({
      // the title is free text from the agent: a rule remembered under it would hold for any call with that title
      tool: TOOL_NAMES[callKind] ?? 'Tool',
      input: call?.rawInput ?? { description: call?.title ?? '' },
    });
    if (t.signal.aborted) return { outcome: { outcome: 'cancelled' } };
    // "for this session" is remembered by ezAI itself, so the agent only ever gets a one-off answer
    return decision.allow ? select('allow_once') : select('reject_once', 'reject_always');
  }
}

export function createAcpRuntime(): AgentRuntime {
  return new AgentRuntime(async (input, sink) => {
    const conn = new AcpConnection();
    await conn.open(input, sink);
    return conn;
  });
}
