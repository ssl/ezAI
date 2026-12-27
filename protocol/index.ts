// The WebSocket protocol: frames, scopes and the shapes of each namespace.

export type { EventFrameOf, EventName, EventPayloads } from './events.ts';
export type { OpName, OpResults } from './ops.ts';

export const PROTOCOL_VERSION = 1;

// frames
/** Client → server request. Params are always nested under `params` (so ops can take an `id` param). */
export interface RequestFrame {
  id: number;
  op: string;
  params?: Record<string, unknown>;
}
export interface OkFrame {
  id: number;
  ok: true;
  result: unknown;
}
export interface ErrFrame {
  id: number;
  ok: false;
  error: ProtoError;
}
export interface EventFrame {
  ev: string;
  [data: string]: unknown;
}

export interface ProtoError {
  code: ErrorCode;
  message: string;
  details?: unknown;
}
export type ErrorCode =
  | 'bad_request' // malformed frame / schema violation
  | 'unauthorized' // not authenticated
  | 'forbidden' // missing scope / outside fileRoots
  | 'not_found'
  | 'conflict'
  | 'unavailable' // dependency down (ollama, claude binary)
  | 'limit_reached' // subscription usage limit hit
  | 'internal';

// WS close codes
export const CLOSE_AUTH_TIMEOUT_OR_FAILED = 4001;
export const CLOSE_PROTOCOL_ERROR = 4002;

// auth & scopes
// 'session-tools': the token of one code session's session tools (list, read, send, ask); never with any other scope
export const SCOPES = ['admin', 'sessions', 'files', 'models', 'session-tools'] as const;
export type Scope = (typeof SCOPES)[number];
// First frame from client: { op: 'auth', token } or { op: 'auth', pair } (no id needed; server replies { ev: 'auth.ok', scopes } or closes 4001)

export interface HelloResult {
  protocol: number;
  version: string;
  /** The git commit the daemon serves, null outside a git checkout. A client that sees it change after a reconnect reloads. */
  rev: string | null;
  capabilities: string[];
}

/** `{}`: the result of an op that only does something. */
export type Empty = Record<string, never>;

// update (ezAI updating itself from its git checkout)
/** Everything but 'ok' is a reason ezAI will not update itself, and none of them is an error. */
export type UpdateState = 'ok' | 'not_git' | 'no_origin' | 'dirty' | 'diverged';
export interface UpdateCommit {
  sha: string;
  subject: string;
}
/** How the last update ended: anything but 'updated' means ezAI went back to `from`, or with 'rollback_failed' could not. */
export type UpdateResult = 'updated' | 'rolled_back' | 'preflight_failed' | 'install_failed' | 'rollback_failed';
export interface UpdateStatus {
  state: UpdateState;
  /** HEAD of the checkout; null when `state` is 'not_git'. */
  rev: string | null;
  /** Commits on origin/main that the checkout does not have yet, as of `checkedAt`. */
  behind: number;
  /** Those commits, newest first (at most 50). */
  commits: UpdateCommit[];
  /** When origin was last asked (ISO); null before the first `update.check`. */
  checkedAt: string | null;
  /** True when the daemon runs under the supervisor of `ezai start`, which can restart it and roll back. */
  supervised: boolean;
  /** True when an applied update is not fully running yet: restart ezAI by hand. */
  manualRestart: boolean;
  /** True while an `update.apply` runs. */
  applying: boolean;
  last?: { at: string; from: string; to: string; result: UpdateResult; error?: string };
}
/** The steps of `update.apply`, in order; 'rollback' only after a failed 'install' or 'preflight', 'restart' only when the daemon has to restart. */
export type UpdatePhase = 'fetch' | 'merge' | 'install' | 'preflight' | 'rollback' | 'restart';

// profiles
export type ProfileType = 'claude' | 'chatgpt' | 'google' | 'ollama' | 'api';
export type ApiProtocol = 'anthropic' | 'openai';
export const API_PRESET_IDS = [
  'anthropic',
  'openai',
  'openrouter',
  'deepseek',
  'groq',
  'mistral',
  'xai',
  'gemini',
  'together',
  'lmstudio',
  'vllm',
  'custom',
] as const;
export type ApiPresetId = (typeof API_PRESET_IDS)[number];
export type CodexWireApi = 'responses' | 'chat';

/** A provider the user picks when adding an API account; fills protocol and base URLs. */
export interface ApiPreset {
  id: ApiPresetId;
  name: string;
  protocol: ApiProtocol; // chat sessions and the model list
  baseUrl: string; // '' for custom
  codeProtocol: ApiProtocol; // 'anthropic' = Claude Code, 'openai' = Codex
  codeBaseUrl: string; // equals baseUrl unless the provider has a separate Anthropic endpoint
  wireApi?: CodexWireApi; // codeProtocol 'openai' only
  needsKey: boolean;
  local: boolean;
  /** The server reads `chat_template_kwargs`, so chat can ask for no thinking (vLLM, llama.cpp; custom on OpenAI). */
  thinkingSwitch: boolean;
  /** A local or custom OpenAI-compatible server: which engine runs code sessions is tested, not known (`profiles.checkCode`). */
  codeChoice: boolean;
  docs: string;
}
/** The non-secret settings of an api profile. */
export interface ApiSettings {
  preset: ApiPresetId;
  protocol: ApiProtocol;
  baseUrl: string;
  codeProtocol: ApiProtocol;
  codeBaseUrl: string;
  wireApi?: CodexWireApi;
  /** A model server of the user's own (LM Studio, vLLM), not paid per token. */
  local?: true;
  /** false: the server offers no API a code engine can use, so the account only chats. */
  code?: false;
  models: string[]; // added by hand
  /** Set by the user: the account's models take images, or not, whatever the model list says. */
  images?: boolean;
  /** false: chat asks the server for no thinking (`chat_template_kwargs.enable_thinking`); only where the preset has a thinking switch. */
  thinking?: boolean;
  /** Whether a key is stored, also for providers where it is optional. */
  keyStored: boolean;
}
export type UnavailableReason = 'no_chat_client' | 'no_code_client' | 'no_code_api' | 'no_tools' | 'context_small';
export interface KindAvailability {
  ok: boolean;
  reason?: UnavailableReason;
  images: boolean;
}
/** Smallest context window (tokens) a model needs for code sessions: the agent's system prompt and tools take ~20k. */
export const MIN_CODE_CONTEXT = 32_768;

export interface Profile {
  id: string;
  label: string;
  type: ProfileType;
  color: number;
  isolated?: boolean;
  hasSecret: boolean; // signed in and usable; never the secret itself
  images: boolean; // this account's engine takes images attached to a message (false: sessions.create/send refuse them)
  env?: Record<string, string>; // non-secret env vars added to every Claude Code process of this profile
  additionalDirectories?: string[]; // extra dirs (inside fileRoots) Claude Code may access
  /** What each session kind can do before a model is picked; `images` is kinds.chat.images || kinds.code.images. */
  kinds: Record<SessionKind, KindAvailability>;
  api?: ApiSettings; // type 'api' only
}

/** Result of `profiles.test`: `detail` says what answered (client version, signed-in account) when ok. */
export interface ProfileTestResult {
  ok: boolean;
  detail?: string;
  error?: string;
}

export interface ProviderStatus {
  type: ProfileType;
  name: string;
  installed: boolean;
  version: string | null;
  install: string | null; // command the user can run to install the client
  docs: string;
  images: boolean; // accounts of this provider take images attached to a message
}

/** `group` separates the live list of supportedModels() from the fixed catalogue. */
/** Where Claude Code's picker files a model: the few in front, or behind "More models". */
export type ModelSection = 'main' | 'more';
export interface ModelOption {
  id: string;
  label: string;
  profileType: ProfileType;
  local?: boolean;
  group?: string;
  /** Claude profiles only. */
  section?: ModelSection;
  description?: string;
  contextWindow?: number;
  tools?: boolean; // as the provider reports it; absent = not reported
  /** Absent: same as the profile's kinds. */
  kinds?: Record<SessionKind, KindAvailability>;
}
/** Which code engine an OpenAI-compatible server can carry: Codex needs its Responses API, Claude Code an Anthropic Messages API. */
export interface ApiCodeCheck {
  /** The engine to use: 'openai' (Codex), 'anthropic' (Claude Code), or null for none. */
  codeProtocol: ApiProtocol | null;
  /** Where that engine connects; absent when there is none. */
  codeBaseUrl?: string;
  /** Codex's request, a developer message on /responses, was taken. */
  responses: boolean;
  /** /v1/messages answered. */
  messages: boolean;
  /** What the server said to the engine that was not picked, or to both when none was. */
  detail?: string;
}
/** Result of `profiles.probeApi`. */
export interface ApiProbeResult {
  ok: boolean;
  models: ModelOption[];
  error?: string;
  /** Only for a preset with `codeChoice`, once the server listed a model to test with. */
  code?: ApiCodeCheck;
}

/** One subscription window of a profile, from the latest rate_limit_event. */
export interface LimitWindow {
  key: string; // five_hour | seven_day | seven_day_opus | seven_day_sonnet | seven_day_overage_included (Fable's own) | overage | …
  utilization: number | null; // 0..1
  resetsAt: string | null; // ISO
  status: 'allowed' | 'allowed_warning' | 'rejected' | string;
  updatedAt: string; // ISO
  overageStatus?: string | null;
  overageResetsAt?: string | null;
  isUsingOverage?: boolean | null;
}
export interface ProfileLimits {
  profileId: string;
  windows: LimitWindow[];
}
export interface McpServerInfo {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled' | string;
  error?: string;
  serverInfo?: { name: string; version: string };
  toolCount?: number;
}

// sessions
export type SessionKind = 'code' | 'chat'; // code = agent with tools (Claude Code/Codex/ACP); chat = no tools (Ollama, API, Claude via SDK)
export type PermissionMode = 'ask' | 'accept-edits' | 'plan' | 'bypass';
export const PERMISSION_MODES: readonly PermissionMode[] = ['ask', 'accept-edits', 'plan', 'bypass'];
export type Effort = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORTS: readonly Effort[] = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
export type SessionStatus = 'idle' | 'running' | 'waiting_approval' | 'limit_reached' | 'error' | 'done';

export interface SessionInfo {
  id: string;
  kind: SessionKind;
  profileId: string;
  model: string;
  cwd: string | null;
  title: string;
  status: SessionStatus;
  permissionMode: PermissionMode;
  turnPermissionMode?: PermissionMode; // the running turn keeps this mode to its end: ChatGPT takes a new mode with the next message
  createdAt: string;
  updatedAt: string;
  parentId?: string | null;
  transferredFrom?: string | null;
  background?: boolean;
  effort: Effort; // SDK option `effort` ('default' = not set)
  archived?: boolean; // hidden from the sidebar's main list
  hidden?: boolean; // in no list of sessions: reached from the routine that started it
  browser: boolean; // side browser available to Claude: always true for code sessions
  computer?: boolean; // computer use switched on for this session; it acts only while computer use is on in settings
  autoCompact?: boolean | null; // compacts on its own near the end of the context window; null: as settings.autoCompact says
  context?: ContextFill | null; // context fill after the last turn
  workers?: number; // subagents and background tasks at work now, also between turns; absent when none
}
export interface ContextFill {
  used: number;
  window: number;
}

/** `content` is only the start of a tool's output of `length` characters: `sessions.output` has all of it. */
export interface OutputCut {
  ref: string;
  length: number;
}

/** parentToolUseId: set on parts produced inside a subagent (the Task/Agent tool_use that started it). */
export type MessagePart =
  | { type: 'text'; text: string; parentToolUseId?: string }
  | { type: 'thinking'; text: string; parentToolUseId?: string }
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown; parentToolUseId?: string }
  | {
      type: 'tool_result';
      toolUseId: string;
      content: string;
      isError?: boolean;
      images?: ImageData[];
      parentToolUseId?: string;
      cut?: OutputCut;
    }
  | ({ type: 'image'; parentToolUseId?: string } & ImageData)
  /** A file the user sent along (`sessions.upload`), kept by the daemon at `path`, outside the session's folder. */
  | { type: 'file'; name: string; path: string; size: number; mediaType: string; parentToolUseId?: string }
  /**
   * In a system message: the conversation before it was compacted. `summary` is what an ezAI chat (API, Ollama) sends in place
   * of the older messages; Claude Code and Codex keep their own summary, so it is absent there. `auto`: compacted because the
   * context passed the threshold of the settings, not by /compact.
   */
  | { type: 'compaction'; auto: boolean; summary?: string; tokensBefore?: number; parentToolUseId?: string };

/** An image as base64 (pasted by the user, or returned by a tool such as a screenshot). */
export interface ImageData {
  mediaType: string;
  data: string;
  /** Set instead of `data` (then empty) in history fetched with `imageRefs`; `sessions.image` returns the image. */
  ref?: string;
}

/** `sessions.upload`: the upload so far; `received` is the offset of the next chunk. */
export interface UploadState {
  id: string;
  received: number;
}

/** A subagent or background task of a Claude Code session; it lives as long as the session's Claude Code process. */
export type AgentTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped' | 'paused';
export interface AgentTask {
  id: string;
  /** SDK task_type, e.g. 'local_bash', 'local_agent', 'monitor'; 'agent' when only a subagent_type is known. */
  type: string;
  description: string;
  status: AgentTaskStatus;
  background: boolean;
  toolUseId?: string;
  subagentType?: string;
  summary?: string;
  lastTool?: string;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
  startedAt: string;
  endedAt?: string;
}

export interface SessionMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  parts: MessagePart[];
  createdAt: string;
  model?: string;
  /** On the system note of a model switch Claude Code made on its own: the model before and after it. */
  switch?: { from: string; to: string };
  /** On a user message another session put in with its session tools: that session, with its title at the time. */
  from?: MessageSource;
}
export interface MessageSource {
  sid: string;
  title: string;
}

/**
 * What "allow for this session" would remember for a request: that exact `command`, a read-only `program` (on files inside
 * `folder` when it has one), the `path` of the working folder (file tools), a site's `origin`, or the whole `tool` by name.
 */
export interface ApprovalRule {
  kind: 'command' | 'program' | 'origin' | 'tool' | 'path';
  label: string;
  /** For `program`: the folder its file arguments must lie in, outside its dot-paths. */
  folder?: string;
}
/** A tool call waiting for the user's answer (sessions.get → pendingApprovals, event session.approval). */
export interface PendingApproval {
  aid: string;
  tool: string;
  /** The tool's arguments; their shape depends on the tool (an object for every Claude Code tool). */
  input: unknown;
  /** Permission updates the engine proposes; opaque to clients, and the daemon never applies them. */
  suggestions?: unknown[];
  /** Null when "allow for this session" would remember nothing, so only a one-off answer is offered. */
  remember: ApprovalRule | null;
  /** The page a browser tool that loads a URL opens, as the daemon reads its input (a search becomes a search URL). */
  url?: string;
}
/** The /goal a Claude Code session works towards. */
export interface SessionGoal {
  condition: string;
  iterations: number;
  lastReason?: string;
}
/** A stretch of a session's messages, oldest first (`sessions.messages`). */
export interface MessagePage {
  messages: SessionMessage[];
  /** Older messages exist than the first of `messages`. */
  hasMore: boolean;
}
export interface SessionDetail {
  session: SessionInfo;
  messages: SessionMessage[];
  /** Older messages exist than the first of `messages`: always false without `limit` and `from`. */
  hasMore: boolean;
  pendingApprovals: PendingApproval[];
  tasks: AgentTask[];
  /** True while the session's Claude Code process is alive. */
  process: boolean;
  goal: SessionGoal | null;
}
/** A slash command or skill of a session (`sessions.commands`). */
export interface CommandInfo {
  name: string;
  description: string;
  kind: 'command' | 'skill';
  hint?: string;
}
/** Result of `sessions.rewind`; the counts are only there when Claude Code reports them. */
/** `sessions.undoTo`: the session after it, and the text and images of the user message that was taken back. */
export interface UndoResult {
  session: SessionInfo;
  text: string;
  images: ImageData[];
}
export interface RewindResult {
  canRewind: boolean;
  error?: string;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
}
/** An MCP server of a session's live Claude Code process (`sessions.mcp`); `tools` is how many tools it offers. */
export interface SessionMcpServer {
  name: string;
  status: string;
  error?: string;
  tools?: number;
}
/** A session as the session tools list it (`sessionTools.list`); `self` marks the session that asks. */
export interface ToolSession {
  id: string;
  title: string;
  /** The label of its account. */
  account: string;
  kind: SessionKind;
  folder: string | null;
  status: SessionStatus;
  /** Subagents and background tasks at work, also while it is idle itself. */
  workers?: number;
  self?: boolean;
}
/** What `sessionTools.ask` got: the text of the turn's last answer; null with `timedOut`, or when the turn ended without one. */
export interface ToolAnswer {
  answer: string | null;
  timedOut?: boolean;
  /** The turn ended in an error or at a usage limit. */
  error?: string;
}
export interface SessionUsage {
  sid: string;
  profileId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
  context?: ContextFill;
}

// files
export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
  mtime: string;
  /** Symlinks only: whether the link points at a directory (false when the target is gone or outside the roots). */
  isDir?: boolean;
}
/** Result of `files.read`: `content` is absent for binaries that are not images (and for truncated images). */
export interface FileReadResult {
  content?: string;
  encoding: 'utf8' | 'base64';
  size: number;
  mime: string;
  truncated: boolean;
}

// models (ollama)
export interface LocalModel {
  name: string;
  size: number;
  family?: string;
  parameterSize?: string;
  quantization?: string;
  modifiedAt?: string;
  loaded?: boolean;
  capabilities?: string[];
}
/** Result of `models.ollamaStatus`; `setting` is true while models.ollamaSetup is still at work. */
export interface OllamaStatusResult {
  installed: boolean;
  brew: boolean;
  running: boolean;
  setting: boolean;
}
/** Payload of `models.pull`: progress of one download; the last one has `done: true` (and `error` when it failed). */
export interface ModelPullProgress {
  name: string;
  status: string;
  completed?: number;
  total?: number;
  done: boolean;
  error?: string;
}
/** What a model in the store is for. */
export type ModelUse = 'chat' | 'code' | 'reasoning' | 'small';
export type ModelCapability = 'tools' | 'vision' | 'thinking' | 'embedding';
/** One tag of the Ollama library. `size` is its exact download in bytes; `sizeMax` the largest variant of the tag (an MLX or NVFP4 build some machines get), when bigger. `context` in tokens. */
export interface CatalogModel {
  name: string;
  family: string;
  params?: string;
  size: number;
  sizeMax?: number;
  context?: number;
  capabilities: ModelCapability[];
  uses: ModelUse[];
}
/** How a model suits this computer: runs in GPU (or unified) memory, only with memory to spare beyond it, not at all, or there is no disk for it. `unknown` when Ollama runs elsewhere. */
export type ModelFit = 'runs' | 'tight' | 'too_big' | 'no_space' | 'unknown';
export interface StoreModel extends CatalogModel {
  fit: ModelFit;
}
/** Result of `models.hardware`: what decides which local models run well. Bytes throughout. */
export interface ModelHardware {
  platform: string;
  arch: string;
  /** The chip (Apple Silicon) or CPU. */
  chip?: string;
  memory: number;
  /** Apple Silicon: the GPU shares the memory. */
  unified: boolean;
  /** NVIDIA GPUs, from nvidia-smi. */
  gpus: { name: string; memory: number }[];
  /** Memory a model runs fast in: what macOS lets the GPU use, or the VRAM; half the memory without a GPU. */
  fast: number;
  /** The most a model can take at all, slowly: with memory beyond the GPU's. */
  max: number;
  /** Free space where Ollama keeps its models; null when unknown. */
  diskFree: number | null;
}
/** Result of `models.catalog`. `picks` names the best model per use that runs here. */
export interface ModelCatalogResult {
  models: StoreModel[];
  picks: Partial<Record<'chat' | 'code' | 'small', string>>;
  hardware: ModelHardware;
  /** Whether Ollama runs on this computer; when not, every fit is `unknown`. */
  local: boolean;
  /** `live`: sizes confirmed by the registry just now; `bundled`: as checked on `checked` (the registry was not reached). */
  source: 'live' | 'bundled';
  checked: string;
}

/** `text`: a model Ollama runs. `image`: a variant of an image model the image engine knows. */
export type HfKind = 'text' | 'image';
export type HfSort = 'trending' | 'downloads' | 'new';
/** A model repository on Hugging Face, as `models.hfSearch` lists it. */
export interface HfModel {
  repo: string;
  downloads: number;
  likes: number;
  license?: string;
  /** Number of weights. */
  params?: number;
  context?: number;
  vision?: boolean;
  /** The image model it is a variant of. */
  family?: string;
}
/** One build of a repository, smallest first. */
export interface HfBuild {
  /** `Q4_K_M`, or the file when its name says no quantization. */
  label: string;
  /** What installs it: a name for `models.pull` (text), a file for `images.add` (image). */
  install: string;
  size: number;
  fit: ModelFit;
}
/** Result of `models.hfBuilds`. */
export interface HfBuilds {
  repo: string;
  license?: string;
  /** Only for people the owner lets in: neither Ollama nor ezAI can download it. */
  gated: boolean;
  builds: HfBuild[];
  /** The build to take when in doubt: the best one up to Q4_K_M that runs well. */
  pick: string | null;
  /** It has only builds in several files, which Ollama cannot download. */
  split: boolean;
}

// images: stable-diffusion.cpp on this computer
export interface ImageModel {
  id: string;
  name: string;
  license: string;
  licenseUrl: string;
  /** It can change a picture, not only make one. */
  edits: boolean;
  /** Bytes of all its files. */
  size: number;
  fit: ModelFit;
  installed: boolean;
  /** Its main file on Hugging Face: `owner/name/file.gguf`. */
  main: string;
}
/** `images.status` */
export interface ImageStatus {
  /** `unsupported`: there is no build of the engine for this computer. */
  engine: 'ready' | 'missing' | 'unsupported';
  /** The model pictures are made with; null while none is installed. */
  model: string | null;
  models: ImageModel[];
  /** The model that downloads now, with the engine when that is missing too. */
  download: { id: string; received: number; total: number } | null;
  /** Why the last download failed; null after one that worked. */
  error: string | null;
  /** Claude's code sessions may make pictures (mcp__images__*). */
  sessions: boolean;
}
export interface Picture {
  id: string;
  prompt: string;
  /** The name of the model that made it. */
  model: string;
  width: number;
  height: number;
  /** It was made from another picture. */
  edited: boolean;
  seconds: number;
  createdAt: string;
}
export type ImageJobState = 'queued' | 'loading' | 'drawing' | 'finishing' | 'done' | 'failed' | 'cancelled';
/** A picture being made. */
export interface ImageJob {
  id: string;
  prompt: string;
  width: number;
  height: number;
  state: ImageJobState;
  step?: number;
  steps?: number;
  /** A small PNG of how far it is, in base64. */
  preview?: string;
  picture?: Picture;
  error?: string;
}
/** `images.list`: newest first. */
export interface PictureList {
  pictures: Picture[];
  jobs: ImageJob[];
  more: boolean;
}

// usage
export interface SystemStats {
  at: string;
  cpu: number;
  cores: number;
  load: number;
  memTotal: number;
  memUsed: number;
  daemonRss: number;
  host: string;
  platform: string;
}
export interface UsageRow {
  key: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: number;
}

/** Which accounts a memory block, MCP server, skill or saved prompt applies to: every account (also ones added later) or the listed profile ids. */
export type AccountScope = 'all' | string[];

// memory
/** Text the user wants every session of the accounts in `scope` to know. */
export interface MemoryBlock {
  id: string;
  title: string;
  text: string;
  enabled: boolean;
  scope: AccountScope;
  /** Position in the list, 0 first; blocks are injected in this order. */
  order: number;
  createdAt: string;
  updatedAt: string;
}

// skills
/** A folder in ezAI's skills folder with a SKILL.md, linked into the config dir of each account in `scope` while enabled. */
export interface Skill {
  /** The folder's name. */
  id: string;
  /** `name` of the SKILL.md frontmatter, else the folder's name. */
  name: string;
  description: string;
  /** Absolute path of the folder. */
  folder: string;
  enabled: boolean;
  scope: AccountScope;
  /** When SKILL.md last changed. */
  updatedAt: string;
}
/** `skills.get`: a skill with the text of its SKILL.md. */
export interface SkillDetail extends Skill {
  text: string;
}
export interface SkillsList {
  /** The skills folder. */
  dir: string;
  skills: Skill[];
}
/** `skills.search`: a skill on skills.sh, or one found in a pasted GitHub repository (then `installs` is null and `path`, `ref` say where). */
export interface SkillHubResult {
  /** `owner/repo` on GitHub. */
  source: string;
  skillId: string;
  name: string;
  installs: number | null;
  /** The skill's folder in the repository ('' for the root). */
  path?: string;
  /** The commit it was found at. */
  ref?: string;
}
/** `skills.preview`: what `skills.install` with the same `source`, `path` and `ref: rev` writes. */
export interface SkillPreview {
  source: string;
  skillId: string;
  name: string;
  description: string;
  /** The commit the files are read from. */
  rev: string;
  /** The skill's folder in the repository ('' for the root). */
  path: string;
  /** Paths relative to the folder, with their size in bytes; links are left out. */
  files: { path: string; size: number }[];
  /** Symbolic links in the folder, which are not installed. */
  links: string[];
  bytes: number;
  /** Within the limits of an install (500 files, 20 MB). */
  fits: boolean;
  /** The frontmatter of SKILL.md. */
  fields: Record<string, string>;
  /** SKILL.md, at most 100000 characters. */
  text: string;
  /** The folder name it gets in the skills folder. */
  installAs: string;
  /** A skill of that name is there already. */
  installed: boolean;
}

// saved prompts
/** Text the user calls with `/name` in any session; the app puts it in the message before sending. */
export interface SavedPrompt {
  id: string;
  /** Lower-case slug, unique: what follows the `/`. */
  name: string;
  description: string;
  /** May hold `$ARGUMENTS`, which takes what is typed after the name. */
  text: string;
  scope: AccountScope;
  createdAt: string;
  updatedAt: string;
}

// MCP servers
export type McpTransport = 'stdio' | 'http' | 'sse';
/**
 * An MCP server the user added in ezAI, given to the code sessions of the accounts in `scope` while enabled. Values of
 * `env` and `headers` are secrets: kept in the secret store, never sent back; only their names are here.
 */
export interface McpServer {
  id: string;
  /** The server's key: tools are called `mcp__<name>__<tool>`. */
  name: string;
  transport: McpTransport;
  /** stdio: the program and its arguments. */
  command?: string;
  args?: string[];
  /** stdio: names of the environment variables it gets. */
  env?: string[];
  /** http and sse: the endpoint. */
  url?: string;
  /** http and sse: names of the headers sent with every request. */
  headers?: string[];
  enabled: boolean;
  scope: AccountScope;
  createdAt: string;
  updatedAt: string;
}
/** `mcp.test`: what the server said when ezAI connected and listed its tools. */
export interface McpTestResult {
  ok: boolean;
  error?: string;
  serverInfo?: { name: string; version: string };
  tools: { name: string; description?: string }[];
}

// routines & tasks
/** Where the sessions of a routine are kept: among the others, in the archive, or only with the routine (`SessionInfo.hidden`). */
export type SessionPlace = 'list' | 'archive' | 'hidden';
export const SESSION_PLACES: readonly SessionPlace[] = ['list', 'archive', 'hidden'];
export interface Routine {
  id: string;
  name: string;
  cron: string;
  enabled: boolean;
  profileId: string;
  model?: string;
  cwd?: string;
  prompt: string;
  permissionMode: PermissionMode;
  concurrency: 'skip' | 'queue';
  sessions: SessionPlace;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
}
export interface TaskInfo {
  id: string;
  sessionId: string;
  routineId?: string | null;
  agentId?: string;
  status: 'queued' | 'running' | 'done' | 'error';
  startedAt?: string;
  endedAt?: string;
  summary?: string;
}

// audit
export interface AuditEntry {
  id: number;
  at: string;
  clientId: string;
  op: string;
  profileId?: string | null;
  summary: string;
}

// agents
// An agent is a standing worker that runs its jobs one at a time as background sessions; a finished job waits for review.
export interface Agent {
  id: string;
  name: string;
  role: string;
  instructions: string;
  profileId: string;
  model?: string;
  cwd?: string;
  permissionMode: PermissionMode;
  paused: boolean;
  status: 'idle' | 'working' | 'paused';
  open: number;
  createdAt: string;
}
export interface AgentJob {
  id: string;
  agentId: string;
  title: string;
  description: string;
  status: 'todo' | 'running' | 'review' | 'done' | 'error';
  feedback?: string;
  sessionId?: string;
  result?: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
}

// themes, store, settings
export interface ThemeMeta {
  id: string;
  name: string;
  mode: 'dark' | 'light';
  extends?: string;
}
export interface Theme extends ThemeMeta {
  tokens: Record<string, string>;
  css?: string;
}
/** `startup.get`: whether ezAI starts at login. */
export interface StartupStatus {
  /** What starts it: launchd on macOS, systemd on Linux; null where ezAI has nothing for it. */
  manager: 'launchd' | 'systemd' | null;
  atLogin: boolean;
  /** This daemon runs under that service. */
  service: boolean;
  /** Open the desktop app once when ezAI started at login. */
  openDesktop: boolean;
}
/** Why a change of Phone access failed: in `TailscaleStatus.error`, and as the `details` of the error of `tailscale.set`. */
export interface TailscaleError {
  reason: 'not_installed' | 'logged_out' | 'serve_disabled' | 'funnel_disabled' | 'taken' | 'failed';
  message: string;
  /** Where to sign in, or where the tailnet's admin allows Serve or Funnel. */
  url?: string;
}
/** `tailscale.status`: reaching ezAI over Tailscale, on the tailnet (Serve) or from the internet (Funnel). */
export interface TailscaleStatus {
  installed: boolean;
  version: string | null;
  /** Tailscale's BackendState (Running, NeedsLogin, Stopped, ...); null when it could not be read. */
  state: string | null;
  loggedIn: boolean;
  online: boolean;
  /** `https://<this machine's name on the tailnet>`; null before sign-in. */
  url: string | null;
  /** https on that name reaches this daemon now. */
  served: boolean;
  /** And from the internet. */
  funneled: boolean;
  /** Where to sign in to Tailscale, while it asks for that. */
  loginUrl: string | null;
  /** What is saved; ezAI puts it back at every start. */
  settings: { serve: boolean; funnel: boolean };
  /** Why the last change or the start's re-apply failed; null after one that worked. */
  error: TailscaleError | null;
}
/** `devices.pair`: a one-time code a phone signs in with (`{op:'auth', pair}`), for a device token of its own. */
export interface PairingCode {
  code: string;
  expiresAt: string;
}
/** A device that signed in with a pairing code and holds a token of its own, until it is removed or the main token is rotated. */
export interface Device {
  id: string;
  /** Browser and system read from its user agent, e.g. "iPhone Safari"; empty when neither is known. */
  name: string;
  userAgent: string;
  createdAt: string;
  lastSeenAt: string;
  /** The device of the client that asked. */
  current: boolean;
}
/** One of the folders ezAI may open (`fileRoots`), as `folders.get` lists them; the first is where a new session starts. */
export interface FolderRoot {
  /** As stored: absolute, or starting with `~/`. */
  path: string;
  /** Absolute, `~` expanded. */
  abs: string;
  /** It is a folder that exists now. */
  exists: boolean;
}
/** `folders.browse`: the subfolders of one folder anywhere on this computer, to pick a new folder from; no files. */
export interface FolderListing {
  /** Absolute and real. */
  path: string;
  dirs: Array<{ name: string; path: string }>;
}
/** `computer.status`: computer use runs only on macOS; `permissions` is null when they could not be read, `error` says why. */
export interface ComputerStatus {
  supported: boolean;
  enabled: boolean;
  permissions: { screen: boolean; accessibility: boolean } | null;
  error?: string;
}
export type ComputerPane = 'screen' | 'accessibility';
export interface Settings {
  language: 'nl' | 'en';
  theme: string;
  approvalTimeoutSec?: number | null;
  /** Compact a session's conversation on its own once its context passes `autoCompactPercent` of the model's window. */
  autoCompact: boolean;
  /** 50 to 95. */
  autoCompactPercent: number;
}
/** Where `voice.transcribe` sends audio: whisper.cpp on this computer, or an API account with `/audio/transcriptions`. */
export type VoiceBackend = 'local' | 'api';
/** A whisper.cpp model the daemon can download (`ggml-<name>.bin`). */
export type VoiceModelName = 'base' | 'small' | 'medium' | 'large-v3-turbo' | 'large-v3';
export interface VoiceModel {
  name: VoiceModelName;
  /** Bytes of the download. */
  size: number;
  installed: boolean;
  /** Bytes so far while it downloads; absent otherwise. */
  received?: number;
}
/** `voice.status`: what speech to text runs on, and whether it can run now. */
export interface VoiceStatus {
  backend: VoiceBackend | null;
  /** A transcription can run now with the chosen backend. */
  ready: boolean;
  local: {
    /** `whisper-cli` and `ffmpeg` were found. */
    whisper: boolean;
    ffmpeg: boolean;
    /** The model the local backend uses. */
    model: VoiceModelName;
    models: VoiceModel[];
    /** Why the last download failed; null after one that worked. */
    error: string | null;
  };
  api: {
    /** An API account on the OpenAI protocol. */
    profileId: string | null;
    /** The transcription model asked for; '' for `defaultModel`. */
    model: string;
    /** What the account's preset transcribes with: `whisper-large-v3-turbo` for Groq, `whisper-1` for the others. */
    defaultModel: string;
  };
  /** What is spoken, as two letters; '' lets the recogniser tell. */
  language: string;
  /** This computer can transcribe while you speak (`voice.liveStart`). */
  live: boolean;
}
/** `voice.transcribe`: the audio so far; `text` once the last chunk is in and the audio was transcribed. */
export interface VoiceTranscript {
  id: string;
  received: number;
  text: string | null;
}

// master: every session at a glance, and the dispatcher that acts on what the user says
/** A session as the Master screen shows it. */
export interface MasterSession {
  id: string;
  title: string;
  kind: SessionKind;
  profileId: string;
  model: string;
  status: SessionStatus;
  updatedAt: string;
  /** When the turn that runs now began; null while none runs. */
  turnStartedAt: string | null;
  /** When the last turn ended; null while one runs, or when this daemon saw none. */
  turnEndedAt: string | null;
  /** The tool it used last in this turn, with one line of what it was given. */
  action: MasterTool | null;
  /** Its task list: how many steps are done; null without one. */
  steps: { done: number; total: number } | null;
  /** What waits for an answer. */
  approvals: Array<MasterTool & { aid: string }>;
  /** Its subagents and background tasks: the running ones, and those that ended in the last quarter of an hour. */
  workers: AgentTask[];
}
export interface MasterTool {
  tool: string;
  detail: string;
}
/** `risky`: the master asks before it approves something that deletes, pushes, publishes or pays. */
export type MasterConfirm = 'risky' | 'always' | 'never';
/** What the Master screen draws: lanes on a timeline, or one of the scenes. */
export type MasterView = 'lanes' | 'metro' | 'office' | 'base' | 'mountain' | 'space' | 'garden' | 'radar';
export const MASTER_VIEWS: readonly MasterView[] = ['lanes', 'metro', 'office', 'base', 'mountain', 'space', 'garden', 'radar'];
export interface MasterSettings {
  /** The account and model the master thinks with; null picks the first account that can, and a fast model of it. */
  profileId: string | null;
  model: string | null;
  /** Spoken words count only after the wake word, and for `followSec` after the master was last spoken to. */
  wake: boolean;
  wakeWord: string;
  followSec: number;
  /** The silence that ends a spoken sentence. */
  pauseMs: number;
  /** The web app says the master's answers out loud. */
  speak: boolean;
  /** After the master sent a session something, it tells what the session answered once its turn ends, and when it waits for approval. */
  report: boolean;
  /** Every session's words come by in the master's log as they are said, cut down to a line. */
  feed: boolean;
  confirm: MasterConfirm;
  view: MasterView;
}
/** `waits` and `says` are not something the master did, but what it tells of its own accord: a session it sent to waits for an answer, or a session said something (`feed`). */
export type MasterActionKind = 'send' | 'stop' | 'approve' | 'deny' | 'start' | 'report' | 'open' | 'waits' | 'says';
/** One thing the master did, or tried. */
export interface MasterAction {
  do: MasterActionKind;
  /** The session it is about; for `start` the new one, once it exists. */
  sid?: string;
  /** That session's title at the time. */
  session?: string;
  /** The message sent, the tool approved, or the folder a session started in. */
  detail?: string;
  /** `pending`: waits for the user's yes; `skipped`: the user said no, or did not answer. */
  state: 'pending' | 'done' | 'failed' | 'skipped';
  /** The message waits behind the session's running turn. */
  queued?: boolean;
  error?: string;
}
/** One line of the master's log: what it heard, what it did and what it answered. Words not meant for it are never kept. */
export interface MasterEntry {
  id: string;
  at: string;
  /** What the user said; '' for a line the master adds of its own accord (what a session answered, or that it waits). */
  heard: string;
  /** `confirm`: an action waits for `master.confirm`. */
  state: 'working' | 'confirm' | 'done' | 'failed';
  actions: MasterAction[];
  /** The master's answer, in the user's language; '' when it had nothing to say. */
  say: string;
  /** The line was meant for the master (typed, or spoken with its name) and it found nothing to do or say, also when asked again. */
  unclear?: boolean;
  error?: string;
}
export interface MasterStatus {
  settings: MasterSettings;
  /** The account and model in use; null when no account can run it. */
  account: { profileId: string; model: string } | null;
  sessions: MasterSession[];
  /** The newest entries of the log, oldest first. */
  entries: MasterEntry[];
}
