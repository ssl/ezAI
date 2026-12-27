// The wire between the daemon and a session host: newline-delimited JSON over a unix socket, checked on both sides when read.
import {
  type AgentTask,
  type AgentTaskStatus,
  EFFORTS,
  type ErrorCode,
  type ImageData,
  type KindAvailability,
  type MessagePart,
  type ModelOption,
  type ModelSection,
  PERMISSION_MODES,
  type PermissionMode,
  type ProfileType,
  type SessionGoal,
  type SessionKind,
  type SessionMessage,
} from '../../../protocol/index.ts';
import { isRecord } from '../lib/guards.ts';
import type { McpLaunch, McpRemoteLaunch, McpStdioLaunch } from '../lib/mcp-client.ts';
import type { Engine } from '../lib/providers.ts';
import type { ToolContent, ToolResult } from '../sessions/browser-tools.ts';
import type {
  ApprovalDecision,
  ApprovalRequest,
  Compacted,
  CompactPolicy,
  Runtime,
  SessionHost,
  TurnInput,
  UsageData,
} from '../sessions/runtime.ts';

/** Raised when the meaning of a frame changes. `hello`, `hello.ok` and `shutdown` (layer 0) never change, so a daemon can always tell a host of another version to stop. */
export const HOST_PROTO = 1;

/** A turn's input without the members that are functions, which the host builds itself. */
export type WireTurnInput = Omit<TurnInput, 'env' | 'host' | 'browserServer' | 'mcpServers' | 'computerTool' | 'imageTool'>;

export interface WireError {
  code?: ErrorCode;
  message: string;
}

// durable events (host → daemon, numbered, kept until acked)
type ModelSwitch = Parameters<NonNullable<SessionHost['modelSwitched']>>[0];

export type HostEvent =
  /** A turn opened: `auto` when the engine started it on its own, else the answer to the `turn.start` with the id `start`. */
  | { t: 'turn.begin'; auto: boolean; start?: string }
  /** The `turn.start` with the id `start` arrived during an open turn and went into that turn: both end with the same `turn.end`. */
  | { t: 'turn.merged'; start: string }
  /** `cut`: the host stopped in the middle of the turn (told to, or after a fault), so the turn did not get to finish. */
  | { t: 'turn.end'; error?: WireError; cut?: boolean }
  | { t: 'message'; parts: MessagePart[]; model?: string; id?: string }
  | { t: 'tool'; part: MessagePart }
  | { t: 'usage'; usage: UsageData }
  | { t: 'sdkSession'; id: string }
  | { t: 'rateLimit'; info: unknown }
  | { t: 'limit'; message: string }
  | { t: 'models'; options: ModelOption[] }
  | { t: 'compacting' }
  | { t: 'compacted'; c: Compacted }
  | { t: 'task'; task: AgentTask }
  | { t: 'part'; part: MessagePart }
  | { t: 'goal'; goal: SessionGoal | null }
  | { t: 'modelSwitched'; sw: ModelSwitch }
  | { t: 'process'; alive: boolean };

// requests: host → daemon (`req`), daemon → host (`call`)
export interface ReqParams {
  approval: ApprovalRequest;
  env: Record<string, never>;
  'browser.tool': { name: string; args: unknown };
  'computer.tool': { name: string; args: unknown };
  'image.tool': { name: string; args: unknown };
  mcp: Record<string, never>;
}
export interface ReqResults {
  approval: ApprovalDecision;
  /** Holds the account's credentials: the host hands it to the engine and keeps it nowhere. */
  env: Record<string, string>;
  'browser.tool': ToolResult;
  'computer.tool': ToolResult;
  'image.tool': ToolResult;
  /** Holds the secrets of the user's MCP servers, kept nowhere either. */
  mcp: McpLaunch[];
}
export type ReqMethod = keyof ReqParams;

export interface CallParams {
  inject: { prompt: string; images?: ImageData[]; messageId?: string };
  rewind: { messageId: string; dryRun: boolean };
  mcp: Record<string, never>;
  commands: Record<string, never>;
  mcpToggle: { name: string; enabled: boolean };
  configure: { model?: string; permissionMode?: PermissionMode };
  close: Record<string, never>;
  stopTask: { taskId: string };
}
export interface CallResults {
  inject: boolean;
  rewind: Awaited<ReturnType<NonNullable<Runtime['rewind']>>>;
  mcp: Awaited<ReturnType<NonNullable<Runtime['mcp']>>>;
  commands: Awaited<ReturnType<NonNullable<Runtime['commands']>>>;
  mcpToggle: boolean;
  configure: null;
  close: null;
  stopTask: null;
}
export type CallMethod = keyof CallParams;

/** What `result` holds depends on the method: the asker checks it with `reqResultGuards` / `callResultGuards`. */
export type ResFrame = { t: 'res'; id: number; ok: true; result: unknown } | { t: 'res'; id: number; ok: false; error: WireError };

export type ReqFrame = { [M in ReqMethod]: { t: 'req'; id: number; method: M; params: ReqParams[M] } }[ReqMethod];
export type CallFrame = { [M in CallMethod]: { t: 'call'; id: number; method: M; params: CallParams[M] } }[CallMethod];

// frames
/** Layer 0. `acked`: the last event the daemon has applied; the host sends everything after it again. */
export interface HelloFrame {
  t: 'hello';
  proto: number;
  rev: string;
  acked: number;
}
/** Layer 0. 'idle': exit once no turn and no background task runs. 'now': interrupt, write the spill file, exit. */
export interface ShutdownFrame {
  t: 'shutdown';
  when: 'idle' | 'now';
}

export type DaemonFrame =
  | HelloFrame
  | ShutdownFrame
  /** `id` names this start for good: the daemon sends it again when it cannot know whether it arrived, and the host runs it once. */
  | { t: 'turn.start'; id: string; input: WireTurnInput }
  | { t: 'turn.interrupt' }
  | CallFrame
  | ResFrame
  /** Every event up to `seq` is applied: the host may forget them. */
  | { t: 'ack'; seq: number };

export interface HostSnapshot {
  tasks: AgentTask[];
  goal: SessionGoal | null;
  processAlive: boolean;
  /** The assistant message that is streaming right now: deltas are not sent again, so this is what was said so far. */
  openMessage?: { id: string; text: string; thinking: string };
}

/** Layer 0. `(hostId, seq)` identifies an event for good: a host that was started again has another id. */
export interface HelloOkFrame {
  t: 'hello.ok';
  proto: number;
  hostId: string;
  rev: string;
  engine: Engine;
  pid: number;
  seq: number;
  turnOpen: boolean;
  snapshot: HostSnapshot;
}

export interface EvFrame {
  t: 'ev';
  seq: number;
  ev: HostEvent;
}
export interface DeltaFrame {
  t: 'delta';
  messageId: string;
  part: 'text' | 'thinking';
  text: string;
}

export type HostFrame = HelloOkFrame | EvFrame | DeltaFrame | ReqFrame | ResFrame;

/** The first line of a spill file; the lines after it are the `ev` frames the daemon never acked. */
export interface SpillHeader {
  t: 'spill';
  proto: number;
  hostId: string;
  sid: string;
  engine: Engine;
  seq: number;
}

/** Where a host leaves its unacked events when it exits: next to its socket. */
export function spillPathFor(socket: string): string {
  return `${socket.replace(/\.sock$/, '')}.outbox.ndjson`;
}

/** What a computer tool call answers when the daemon went away while it ran: a click cannot safely be done twice. */
export const COMPUTER_RESTART_RESULT: ToolResult = {
  content: [{ type: 'text', text: 'ezAI restarted during this action; take a screenshot and retry' }],
  isError: true,
};

/** What a picture tool call answers when the daemon went away while it ran. */
export const IMAGE_RESTART_RESULT: ToolResult = {
  content: [{ type: 'text', text: 'ezAI restarted while the picture was being made; try again' }],
  isError: true,
};

/** What a browser tool call answers when the daemon went away while it ran: a click cannot safely be done twice. */
export const BROWSER_RESTART_RESULT: ToolResult = {
  content: [{ type: 'text', text: 'ezAI restarted during this action; take a snapshot and retry' }],
  isError: true,
};

// guards
export type Guard<T> = (v: unknown) => v is T;

/** The shape has to name every member of T, so a field added to a type does not compile until it is checked here. */
function obj<T>(shape: { [K in keyof T]-?: Guard<T[K]> }): Guard<T> {
  return (v): v is T => {
    if (!isRecord(v) || Array.isArray(v)) return false;
    for (const k in shape) if (!shape[k](v[k])) return false;
    return true;
  };
}
/** One of the keys of `values`: a Record over a union has to list every member of it. */
function oneOf<T extends string>(values: Record<T, true>): Guard<T> {
  return (v): v is T => typeof v === 'string' && Object.hasOwn(values, v);
}
function among<T extends string>(values: readonly T[]): Guard<T> {
  return (v): v is T => values.some((x) => x === v);
}
function exactly<const T extends string | boolean | null>(value: T): Guard<T> {
  return (v): v is T => v === value;
}
function opt<T>(g: Guard<T>): Guard<T | undefined> {
  return (v): v is T | undefined => v === undefined || g(v);
}
function nullable<T>(g: Guard<T>): Guard<T | null> {
  return (v): v is T | null => v === null || g(v);
}
function list<T>(g: Guard<T>): Guard<T[]> {
  return (v): v is T[] => Array.isArray(v) && v.every(g);
}
function either<A, B>(a: Guard<A>, b: Guard<B>): Guard<A | B> {
  return (v): v is A | B => a(v) || b(v);
}
/** A union told apart by the member `key`: one guard per value of it. */
function variants<K extends string, U extends Record<K, string>>(key: K, by: { [V in U[K]]: Guard<Extract<U, Record<K, V>>> }): Guard<U> {
  const table = new Map<string, Guard<U>>(Object.entries<Guard<U>>(by));
  return (v): v is U => {
    if (!isRecord(v)) return false;
    const tag = v[key];
    return typeof tag === 'string' && table.get(tag)?.(v) === true;
  };
}

const isString: Guard<string> = (v): v is string => typeof v === 'string';
const isNumber: Guard<number> = (v): v is number => typeof v === 'number' && Number.isFinite(v);
const isBoolean: Guard<boolean> = (v): v is boolean => typeof v === 'boolean';
const isAnything: Guard<unknown> = (_v): _v is unknown => true;
const isCount: Guard<number> = (v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isObject: Guard<Record<string, unknown>> = (v): v is Record<string, unknown> => isRecord(v) && !Array.isArray(v);
/** Params of a request that takes none: whatever is in there is not read. */
const isEmpty: Guard<Record<string, never>> = (v): v is Record<string, never> => isObject(v);
const isStringMap: Guard<Record<string, string>> = (v): v is Record<string, string> => isObject(v) && Object.values(v).every(isString);

const isErrorCode = oneOf<ErrorCode>({
  bad_request: true,
  unauthorized: true,
  forbidden: true,
  not_found: true,
  conflict: true,
  unavailable: true,
  limit_reached: true,
  internal: true,
});
const isWireError = obj<WireError>({ code: opt(isErrorCode), message: isString });
const isEngine = oneOf<Engine>({ 'claude-code': true, codex: true, acp: true });
const isPermissionMode = among(PERMISSION_MODES);
/** A reference stands in for an image only towards clients (`imageRefs`); between daemon and host an image is its data. */
const isImage = obj<ImageData>({ mediaType: isString, data: isString, ref: (v): v is undefined => v === undefined });

const isMessagePart = variants<'type', MessagePart>('type', {
  text: obj({ type: exactly('text'), text: isString, parentToolUseId: opt(isString) }),
  thinking: obj({ type: exactly('thinking'), text: isString, parentToolUseId: opt(isString) }),
  tool_use: obj({ type: exactly('tool_use'), toolUseId: isString, name: isString, input: isAnything, parentToolUseId: opt(isString) }),
  tool_result: obj({
    type: exactly('tool_result'),
    toolUseId: isString,
    content: isString,
    isError: opt(isBoolean),
    images: opt(list(isImage)),
    parentToolUseId: opt(isString),
  }),
  image: obj({ type: exactly('image'), mediaType: isString, data: isString, parentToolUseId: opt(isString) }),
  file: obj({ type: exactly('file'), name: isString, path: isString, size: isNumber, mediaType: isString, parentToolUseId: opt(isString) }),
  compaction: obj({
    type: exactly('compaction'),
    auto: isBoolean,
    summary: opt(isString),
    tokensBefore: opt(isNumber),
    parentToolUseId: opt(isString),
  }),
});

const isTask = obj<AgentTask>({
  id: isString,
  type: isString,
  description: isString,
  status: oneOf<AgentTaskStatus>({ pending: true, running: true, completed: true, failed: true, stopped: true, paused: true }),
  background: isBoolean,
  toolUseId: opt(isString),
  subagentType: opt(isString),
  summary: opt(isString),
  lastTool: opt(isString),
  tokens: opt(isNumber),
  toolUses: opt(isNumber),
  durationMs: opt(isNumber),
  startedAt: isString,
  endedAt: opt(isString),
});
const isGoal = obj<SessionGoal>({ condition: isString, iterations: isNumber, lastReason: opt(isString) });
const isKindAvailability = obj<KindAvailability>({
  ok: isBoolean,
  reason: opt(oneOf({ no_chat_client: true, no_code_client: true, no_tools: true, context_small: true })),
  images: isBoolean,
});
const isModelOption = obj<ModelOption>({
  id: isString,
  label: isString,
  profileType: oneOf<ProfileType>({ claude: true, chatgpt: true, google: true, ollama: true, api: true }),
  local: opt(isBoolean),
  group: opt(isString),
  section: opt(oneOf<ModelSection>({ main: true, more: true })),
  description: opt(isString),
  contextWindow: opt(isNumber),
  tools: opt(isBoolean),
  kinds: opt(obj<Record<SessionKind, KindAvailability>>({ code: isKindAvailability, chat: isKindAvailability })),
});
const isUsage = obj<UsageData>({
  costUsd: opt(isNumber),
  inputTokens: isNumber,
  outputTokens: isNumber,
  cacheReadTokens: isNumber,
  cacheWriteTokens: isNumber,
  context: opt(obj({ used: isNumber, window: isNumber })),
});
const isSessionMessage = obj<SessionMessage>({
  id: isString,
  role: oneOf<SessionMessage['role']>({ user: true, assistant: true, system: true }),
  parts: list(isMessagePart),
  createdAt: isString,
  model: opt(isString),
  switch: opt(obj({ from: isString, to: isString })),
  from: opt(obj({ sid: isString, title: isString })),
});

const isTurnInput = obj<WireTurnInput>({
  credentialVersion: opt(isNumber),
  envModel: opt(isString),
  sid: isString,
  kind: oneOf<SessionKind>({ code: true, chat: true }),
  profileId: isString,
  model: isString,
  cwd: nullable(isString),
  permissionMode: isPermissionMode,
  prompt: isString,
  images: opt(list(isImage)),
  messageId: opt(isString),
  memory: opt(isString),
  mcpKey: opt(isString),
  skills: opt(isString),
  skillsOff: opt(list(isString)),
  effort: among(EFFORTS),
  browser: isBoolean,
  computer: opt(isBoolean),
  drawing: opt(isBoolean),
  autoAllowTools: opt(list(isString)),
  additionalDirectories: list(isString),
  attachments: opt(isString),
  sdkSessionId: nullable(isString),
  fork: opt(obj({ at: isString, dropsTurn: opt(isString) })),
  configDir: isString,
  history: list(isSessionMessage),
  compact: opt(obj<CompactPolicy>({ auto: isBoolean, percent: isNumber, window: opt(isNumber), used: opt(isNumber) })),
});

const isHostEvent = variants<'t', HostEvent>('t', {
  'turn.begin': obj({ t: exactly('turn.begin'), auto: isBoolean, start: opt(isString) }),
  'turn.merged': obj({ t: exactly('turn.merged'), start: isString }),
  'turn.end': obj({ t: exactly('turn.end'), error: opt(isWireError), cut: opt(isBoolean) }),
  message: obj({ t: exactly('message'), parts: list(isMessagePart), model: opt(isString), id: opt(isString) }),
  tool: obj({ t: exactly('tool'), part: isMessagePart }),
  usage: obj({ t: exactly('usage'), usage: isUsage }),
  sdkSession: obj({ t: exactly('sdkSession'), id: isString }),
  rateLimit: obj({ t: exactly('rateLimit'), info: isAnything }),
  limit: obj({ t: exactly('limit'), message: isString }),
  models: obj({ t: exactly('models'), options: list(isModelOption) }),
  compacting: obj({ t: exactly('compacting') }),
  compacted: obj({
    t: exactly('compacted'),
    c: obj<Compacted>({ auto: isBoolean, summary: opt(isString), tokensBefore: opt(isNumber) }),
  }),
  task: obj({ t: exactly('task'), task: isTask }),
  part: obj({ t: exactly('part'), part: isMessagePart }),
  goal: obj({ t: exactly('goal'), goal: nullable(isGoal) }),
  modelSwitched: obj({
    t: exactly('modelSwitched'),
    sw: obj<ModelSwitch>({ from: isString, to: isString, reason: exactly('refusal'), category: opt(nullable(isString)) }),
  }),
  process: obj({ t: exactly('process'), alive: isBoolean }),
});

const isApprovalRequest = obj<ApprovalRequest>({
  tool: isString,
  input: isAnything,
  suggestions: opt(list(isAnything)),
  askRule: opt(isBoolean),
});
const isToolContent = variants<'type', ToolContent>('type', {
  text: obj({ type: exactly('text'), text: isString }),
  image: obj({ type: exactly('image'), data: isString, mimeType: isString }),
});

const isReq = variants<'method', ReqFrame>('method', {
  approval: obj({ t: exactly('req'), id: isCount, method: exactly('approval'), params: isApprovalRequest }),
  env: obj({ t: exactly('req'), id: isCount, method: exactly('env'), params: isEmpty }),
  'browser.tool': obj({
    t: exactly('req'),
    id: isCount,
    method: exactly('browser.tool'),
    params: obj({ name: isString, args: isAnything }),
  }),
  'computer.tool': obj({
    t: exactly('req'),
    id: isCount,
    method: exactly('computer.tool'),
    params: obj({ name: isString, args: isAnything }),
  }),
  'image.tool': obj({
    t: exactly('req'),
    id: isCount,
    method: exactly('image.tool'),
    params: obj({ name: isString, args: isAnything }),
  }),
  mcp: obj({ t: exactly('req'), id: isCount, method: exactly('mcp'), params: isEmpty }),
});
/** What the host accepts as the answer to each of its requests. */
export const reqResultGuards: { [M in ReqMethod]: Guard<ReqResults[M]> } = {
  approval: obj<ApprovalDecision>({ allow: isBoolean, remember: opt(exactly('session')), updatedInput: opt(isObject) }),
  env: isStringMap,
  'browser.tool': obj<ToolResult>({ content: list(isToolContent), isError: opt(isBoolean) }),
  'computer.tool': obj<ToolResult>({ content: list(isToolContent), isError: opt(isBoolean) }),
  'image.tool': obj<ToolResult>({ content: list(isToolContent), isError: opt(isBoolean) }),
  mcp: list(
    either(
      obj<McpStdioLaunch>({
        name: isString,
        transport: exactly('stdio'),
        command: isString,
        args: list(isString),
        env: isStringMap,
      }),
      obj<McpRemoteLaunch>({
        name: isString,
        transport: oneOf({ http: true, sse: true }),
        url: isString,
        headers: isStringMap,
      }),
    ),
  ),
};

const isCall = variants<'method', CallFrame>('method', {
  inject: obj({
    t: exactly('call'),
    id: isCount,
    method: exactly('inject'),
    params: obj({ prompt: isString, images: opt(list(isImage)), messageId: opt(isString) }),
  }),
  rewind: obj({ t: exactly('call'), id: isCount, method: exactly('rewind'), params: obj({ messageId: isString, dryRun: isBoolean }) }),
  mcp: obj({ t: exactly('call'), id: isCount, method: exactly('mcp'), params: isEmpty }),
  commands: obj({ t: exactly('call'), id: isCount, method: exactly('commands'), params: isEmpty }),
  mcpToggle: obj({ t: exactly('call'), id: isCount, method: exactly('mcpToggle'), params: obj({ name: isString, enabled: isBoolean }) }),
  configure: obj({
    t: exactly('call'),
    id: isCount,
    method: exactly('configure'),
    params: obj({ model: opt(isString), permissionMode: opt(isPermissionMode) }),
  }),
  close: obj({ t: exactly('call'), id: isCount, method: exactly('close'), params: isEmpty }),
  stopTask: obj({ t: exactly('call'), id: isCount, method: exactly('stopTask'), params: obj({ taskId: isString }) }),
});
/** What the daemon accepts as the answer to each of its calls. */
export const callResultGuards: { [M in CallMethod]: Guard<CallResults[M]> } = {
  inject: isBoolean,
  rewind: obj({
    canRewind: isBoolean,
    error: opt(isString),
    filesChanged: opt(list(isString)),
    insertions: opt(isNumber),
    deletions: opt(isNumber),
  }),
  mcp: nullable(list(obj({ name: isString, status: isString, error: opt(isString), tools: opt(isNumber) }))),
  commands: nullable(list(obj({ name: isString, description: isString, hint: opt(isString) }))),
  mcpToggle: isBoolean,
  configure: exactly(null),
  close: exactly(null),
  stopTask: exactly(null),
};

const isRes: Guard<ResFrame> = either(
  obj<Extract<ResFrame, { ok: true }>>({ t: exactly('res'), id: isCount, ok: exactly(true), result: isAnything }),
  obj<Extract<ResFrame, { ok: false }>>({ t: exactly('res'), id: isCount, ok: exactly(false), error: isWireError }),
);

export const isHello = obj<HelloFrame>({ t: exactly('hello'), proto: isCount, rev: isString, acked: isCount });
export const isShutdown = obj<ShutdownFrame>({ t: exactly('shutdown'), when: oneOf({ idle: true, now: true }) });

export const isDaemonFrame = variants<'t', DaemonFrame>('t', {
  hello: isHello,
  shutdown: isShutdown,
  'turn.start': obj({ t: exactly('turn.start'), id: isString, input: isTurnInput }),
  'turn.interrupt': obj({ t: exactly('turn.interrupt') }),
  call: isCall,
  res: isRes,
  ack: obj({ t: exactly('ack'), seq: isCount }),
});

const isSnapshot = obj<HostSnapshot>({
  tasks: list(isTask),
  goal: nullable(isGoal),
  processAlive: isBoolean,
  openMessage: opt(obj({ id: isString, text: isString, thinking: isString })),
});
/** Only the members that are the same in every version: what a daemon may read of a host that speaks another one. */
export const isHelloOkLayer0 = obj<Pick<HelloOkFrame, 't' | 'proto' | 'hostId' | 'pid' | 'turnOpen'>>({
  t: exactly('hello.ok'),
  proto: isCount,
  hostId: isString,
  pid: isCount,
  turnOpen: isBoolean,
});
export const isEvFrame = obj<EvFrame>({ t: exactly('ev'), seq: isCount, ev: isHostEvent });

export const isHostFrame = variants<'t', HostFrame>('t', {
  'hello.ok': obj({
    t: exactly('hello.ok'),
    proto: isCount,
    hostId: isString,
    rev: isString,
    engine: isEngine,
    pid: isCount,
    seq: isCount,
    turnOpen: isBoolean,
    snapshot: isSnapshot,
  }),
  ev: isEvFrame,
  delta: obj({ t: exactly('delta'), messageId: isString, part: oneOf({ text: true, thinking: true }), text: isString }),
  req: isReq,
  res: isRes,
});

export const isSpillHeader = obj<SpillHeader>({
  t: exactly('spill'),
  proto: isCount,
  hostId: isString,
  sid: isString,
  engine: isEngine,
  seq: isCount,
});

// framing
/** A line longer than this is not a frame of ours: the connection ends. Images travel as base64 inside frames. */
export const MAX_FRAME = 64 * 1024 * 1024;

/** A prompt with its images above this is refused when it is sent: with the rest of a `turn.start` it has to stay under MAX_FRAME. */
export const MAX_INPUT = MAX_FRAME / 2;

export function encodeFrame(frame: DaemonFrame | HostFrame | SpillHeader): string {
  return `${JSON.stringify(frame)}\n`;
}

/** `onValue` gets what a line holds, still unchecked; a line that is not JSON is skipped. */
export class FrameReader {
  private buffer = '';
  private onValue: (value: unknown) => void;
  private onOverflow: () => void;

  constructor(onValue: (value: unknown) => void, onOverflow: () => void) {
    this.onValue = onValue;
    this.onOverflow = onOverflow;
  }

  push(chunk: string): void {
    // what was kept is the start of a line without its end: only the new part can hold one
    const kept = this.buffer.length;
    this.buffer += chunk;
    let from = 0;
    for (let at = this.buffer.indexOf('\n', kept); at >= 0; at = this.buffer.indexOf('\n', from)) {
      const line = this.buffer.slice(from, at);
      from = at + 1;
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      this.onValue(value);
    }
    this.buffer = this.buffer.slice(from);
    if (this.buffer.length > MAX_FRAME) {
      this.buffer = '';
      this.onOverflow();
    }
  }
}

/** The code of a thrown ProtoErr (or anything shaped like one), without importing the daemon's App. */
export function wireError(e: unknown): WireError {
  const message = e instanceof Error ? e.message : isRecord(e) && typeof e.message === 'string' ? e.message : String(e);
  const code = isRecord(e) && isErrorCode(e.code) ? e.code : undefined;
  return { ...(code ? { code } : {}), message };
}
