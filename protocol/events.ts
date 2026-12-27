// Every event the daemon sends and what it carries besides `ev`.
import type {
  Agent,
  AgentJob,
  AgentTask,
  Device,
  ErrorCode,
  ImageJob,
  ImageStatus,
  MasterEntry,
  MasterSession,
  MasterSettings,
  McpServer,
  MemoryBlock,
  MessagePart,
  ModelPullProgress,
  PendingApproval,
  Profile,
  ProfileLimits,
  Routine,
  SavedPrompt,
  Scope,
  SessionGoal,
  SessionInfo,
  SessionMessage,
  SessionUsage,
  Settings,
  Skill,
  TailscaleStatus,
  TaskInfo,
  UpdatePhase,
  UpdateStatus,
  VoiceStatus,
} from './index.ts';

export interface EventPayloads {
  // connection (sent to one client, by the server itself)
  /** The answer to the auth frame. */
  /** `token`: the new device token, only after a sign-in with a pairing code; the client keeps it instead of the code. */
  'auth.ok': { scopes: Scope[]; clientId: string; token?: string };
  /** A frame after auth that is not a request (no numeric id or no op). */
  error: { message: string };

  // profiles
  'profile.limits': ProfileLimits;
  'profile.updated': { profile: Profile };
  'profiles.changed': { profiles: Profile[] };
  /** End of a `profiles.login` sign-in; only the client that started it gets this. */
  'profiles.login': { id: string; ok: boolean; error?: string };

  // sessions
  'session.updated': { session: SessionInfo };
  'session.deleted': { id: string };
  'session.message': { sid: string; message: SessionMessage };
  /** `catchUp`: the text so far of a message, for a client that came in late. */
  'session.delta': { sid: string; messageId: string; part: 'text' | 'thinking'; text: string; catchUp?: boolean };
  'session.tool': { sid: string; part: MessagePart };
  /** The conversation is being compacted now; the `compaction` note follows when it is done. */
  'session.compacting': { sid: string };
  'session.task': { sid: string; task: AgentTask };
  'session.goal': { sid: string; goal: SessionGoal | null };
  /** With `from`: that message and every later one are gone. Without: the history changed otherwise, read it again. */
  'session.history': { sid: string; from?: string };
  /** `messageId`: the system note that says so. */
  'session.model': { sid: string; from: string; to: string; reason: 'refusal'; category: string | null; messageId: string };
  'session.process': { sid: string; alive: boolean };
  'session.approval': { sid: string } & PendingApproval;
  'session.usage': SessionUsage;
  'session.error': { sid: string; code: ErrorCode; message: string };

  // side browser (the desktop app owns the views)
  'browser.wantPane': { sid: string };
  'browser.wantTab': { sid: string; tabId: string };
  'browser.wantClose': { sid: string; tabId: string };
  'browser.active': { sid: string; tabId: string };

  // computer use
  'computer.updated': { enabled: boolean };

  // models (scope models)
  'models.pull': ModelPullProgress;
  'models.setup': { line: string; done: boolean; error?: string };
  /** A picture on its way: every step, and once more when it is done, failed or cancelled. */
  'images.job': ImageJob;
  /** After every change of what `images.status` tells, and while a model downloads (about 5 a second). */
  'images.updated': { status: ImageStatus };
  'images.deleted': { id: string };

  // routines, tasks, agents
  'routine.updated': { routine: Routine };
  'routine.deleted': { id: string };
  'task.updated': { task: TaskInfo };
  'task.done': { task: TaskInfo };
  'agent.updated': { agent: Agent };
  'agent.deleted': { id: string };
  'agent.job': { job: AgentJob };
  'agent.jobDeleted': { id: string; agentId: string };

  // master (scope admin)
  /** A session of the Master screen changed: its status, tool, steps, approvals or workers. At most ten a second per session. */
  'master.session': { session: MasterSession };
  /** A new line of the master's log, or a change to one. */
  'master.entry': { entry: MasterEntry };
  /** The log was emptied (`master.clear`). */
  'master.cleared': Record<string, never>;
  'master.updated': { settings: MasterSettings; account: { profileId: string; model: string } | null };

  // memory
  /** Every block, in order, after any change (also when a removed account left a block's scope). */
  'memory.updated': { blocks: MemoryBlock[] };

  // MCP servers
  /** Every server, after any change (also when a removed account left a server's scope). */
  'mcp.updated': { servers: McpServer[] };

  // skills and saved prompts
  /** The whole list after a change made through ezAI. */
  'skills.updated': { skills: Skill[] };
  'prompts.updated': { prompts: SavedPrompt[] };

  // settings
  'settings.updated': { settings: Settings };

  // phone access (scope admin)
  /** The signed-in devices after one paired or was removed, or a rotation ended them; `current` is per client. */
  'devices.updated': { devices: Device[] };
  /** After `tailscale.set` and after the re-apply at start. */
  'tailscale.updated': { status: TailscaleStatus };

  // speech to text
  /** After `voice.set`, `voice.remove`, and while a model downloads (about 5 a second) and when it ends. */
  'voice.updated': { status: VoiceStatus };
  /**
   * What a live stream heard, to the client that started it only. `text` with `final` false is the sentence being spoken
   * and replaces the one before; with `final` true it is finished. `flushed` follows a `voice.liveFinish`; `end` closes the stream.
   */
  'voice.live': { id: string; text?: string; final?: boolean; flushed?: boolean; end?: boolean; error?: string };

  // update
  /** A step of a running `update.apply` begins; `message` is detail for a log line (e.g. why a rollback started). */
  'update.progress': { phase: UpdatePhase; message?: string };
  /** With `daemon` true the daemon restarts and the client waits for its reconnect before it reloads. */
  'update.applied': { rev: string; web: boolean; desktop: boolean; daemon: boolean };
  /** A check the daemon ran on its own found something else than before (an update came in, or the checkout changed). */
  'update.status': UpdateStatus;
}
export type EventName = keyof EventPayloads;
export type EventFrameOf<K extends EventName> = { ev: K } & EventPayloads[K];
