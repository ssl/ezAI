// What every op of the daemon answers with; params are validated at runtime by the schema next to each handler.
import type {
  Agent,
  AgentJob,
  ApiCodeCheck,
  ApiPreset,
  ApiProbeResult,
  AuditEntry,
  CommandInfo,
  ComputerStatus,
  Device,
  Empty,
  FileEntry,
  FileReadResult,
  FolderListing,
  FolderRoot,
  HelloResult,
  HfBuilds,
  HfModel,
  ImageData,
  ImageJob,
  ImageStatus,
  LocalModel,
  MasterEntry,
  MasterSettings,
  MasterStatus,
  McpServer,
  McpServerInfo,
  McpTestResult,
  MemoryBlock,
  MessagePage,
  ModelCatalogResult,
  ModelHardware,
  ModelOption,
  OllamaStatusResult,
  PairingCode,
  PictureList,
  Profile,
  ProfileLimits,
  ProfileTestResult,
  ProviderStatus,
  RewindResult,
  Routine,
  SavedPrompt,
  SessionDetail,
  SessionInfo,
  SessionMcpServer,
  Settings,
  Skill,
  SkillDetail,
  SkillHubResult,
  SkillPreview,
  SkillsList,
  StartupStatus,
  SystemStats,
  TailscaleStatus,
  TaskInfo,
  Theme,
  ThemeMeta,
  ToolAnswer,
  ToolSession,
  UndoResult,
  UpdateStatus,
  UploadState,
  UsageRow,
  VoiceStatus,
  VoiceTranscript,
} from './index.ts';

export interface OpResults {
  /** Answered by the server itself, not a registered op. */
  hello: HelloResult;

  'agents.create': Agent;
  'agents.delete': Empty;
  'agents.jobCreate': AgentJob;
  'agents.jobDecide': AgentJob;
  'agents.jobDelete': Empty;
  'agents.jobRetry': AgentJob;
  'agents.jobs': AgentJob[];
  'agents.list': Agent[];
  'agents.update': Agent;

  'audit.list': AuditEntry[];

  'browser.activate': Empty;
  'browser.bind': { url: string; tabId: string };
  'browser.close': Empty;
  'browser.hello': Empty;
  'browser.unbind': Empty;

  'computer.status': ComputerStatus;
  /** Turning it on is refused to a client that is not on this computer. */
  'computer.set': ComputerStatus;
  /** Opens the System Settings pane of a permission on this computer; refused to a remote client. */
  'computer.openSettings': Empty;

  /** Signed-in devices (scope admin): a one-time pairing code, the list, and removing one, which ends its connections. */
  'devices.list': Device[];
  'devices.pair': PairingCode;
  'devices.remove': Device[];

  'files.delete': { trashedTo: string };
  'files.list': FileEntry[];
  'files.mkdir': Empty;
  'files.preview': { url: string };
  /** `mtime` is the version read (pass it to `files.write` as `expectedMtime`); `writable` is false for a file the daemon may not write. */
  'files.read': FileReadResult & { mtime: string; writable: boolean };
  'files.rename': Empty;
  /** The real file behind a path from a chat, and how to show it: `text` is edited, `html`, `image` and `pdf` are previewed. */
  'files.resolve': { path: string; kind: 'text' | 'html' | 'image' | 'pdf' | 'binary'; size: number; mtime: string };
  'files.roots': string[];
  'files.stat': FileEntry;
  /** `size` is the number of bytes written, `mtime` the new version of the file. */
  'files.write': { size: number; mtime: string };

  /** Empties the master's log. */
  'master.clear': Empty;
  /** Answers a master entry that waits in state `confirm`. */
  'master.confirm': Empty;
  /** `heard` false: the words were not meant for the master (no wake word), and nothing is kept of them. */
  'master.say': { heard: boolean; entry?: MasterEntry };
  'master.set': MasterSettings;
  'master.status': MasterStatus;

  'memory.create': MemoryBlock;
  'memory.delete': Empty;
  'memory.list': MemoryBlock[];
  /** The whole list in its new order. */
  'memory.reorder': MemoryBlock[];
  'memory.update': MemoryBlock;

  'prompts.create': SavedPrompt;
  'prompts.delete': Empty;
  'prompts.list': SavedPrompt[];
  'prompts.update': SavedPrompt;

  'skills.create': Skill;
  'skills.delete': Empty;
  'skills.get': SkillDetail;
  'skills.import': Skill;
  /** Installs switched off. */
  'skills.install': Skill;
  'skills.list': SkillsList;
  'skills.preview': SkillPreview;
  'skills.search': SkillHubResult[];
  'skills.update': Skill;

  'mcp.create': McpServer;
  'mcp.delete': Empty;
  'mcp.list': McpServer[];
  /** Starts or connects to the server and lists its tools; `ok: false` with `error` when that failed. */
  'mcp.test': McpTestResult;
  'mcp.update': McpServer;

  /** Installs a variant of an image model from Hugging Face. */
  'images.add': ImageStatus;
  'images.cancel': Empty;
  'images.delete': Empty;
  /** One picture, whole. */
  'images.get': ImageData;
  'images.install': ImageStatus;
  'images.list': PictureList;
  /** Answers at once; the picture comes with `images.job`. */
  'images.make': ImageJob;
  'images.remove': ImageStatus;
  'images.set': ImageStatus;
  'images.status': ImageStatus;
  'images.stopInstall': ImageStatus;

  'models.catalog': ModelCatalogResult;
  'models.claude': ModelOption[];
  'models.delete': Empty;
  'models.hardware': ModelHardware;
  'models.hfBuilds': HfBuilds;
  'models.hfSearch': HfModel[];
  'models.list': LocalModel[];
  'models.ollamaSetup': Empty;
  'models.ollamaStatus': OllamaStatusResult;
  'models.ps': LocalModel[];
  'models.pull': Empty;
  'models.unload': Empty;

  'profiles.add': Profile;
  'profiles.addApi': Profile;
  'profiles.apiPresets': ApiPreset[];
  'profiles.get': Profile;
  'profiles.limits': ProfileLimits[];
  'profiles.linkCancel': Empty;
  'profiles.linkFinish': Profile;
  'profiles.linkStart': { flowId: string; url: string };
  'profiles.list': Profile[];
  /** `url` is the sign-in link when the client hands one out (ChatGPT); Google opens the browser itself. */
  'profiles.login': { url?: string };
  'profiles.loginCancel': Empty;
  'profiles.mcp': McpServerInfo[];
  /** Every option carries `kinds`; `refresh: true` asks an API provider again instead of the cached list. */
  'profiles.models': ModelOption[];
  /** Lists the provider's models with the given settings; saves nothing. */
  'profiles.probeApi': ApiProbeResult;
  /** Which code engine an API account's server can carry; null when it lists no model to test with. Saves nothing. */
  'profiles.checkCode': ApiCodeCheck | null;
  'profiles.providers': ProviderStatus[];
  'profiles.refreshLimits': ProfileLimits;
  'profiles.remove': Empty;
  'profiles.setApiKey': Profile;
  'profiles.setToken': Profile;
  'profiles.test': ProfileTestResult;
  'profiles.update': Profile;

  'routines.create': Routine;
  'routines.delete': Empty;
  'routines.list': Routine[];
  /** `skipped`: the routine is already running and its concurrency is 'skip'. */
  'routines.run': TaskInfo | { skipped: true };
  'routines.update': Routine;

  'sessions.approve': Empty;
  'sessions.close': Empty;
  'sessions.commands': { commands: CommandInfo[] };
  'sessions.create': SessionInfo;
  'sessions.delete': Empty;
  'sessions.files': { files: string[] };
  'sessions.get': SessionDetail;
  'sessions.handover': SessionInfo;
  'sessions.interrupt': Empty;
  'sessions.list': SessionInfo[];
  /** `alive` is false (and `servers` empty) when the session has no live Claude Code process. */
  'sessions.mcp': { alive: boolean; servers: SessionMcpServer[] };
  'sessions.mcpToggle': Empty;
  'sessions.messages': MessagePage;
  'sessions.image': ImageData;
  'sessions.rewind': RewindResult;
  /** The whole output of a tool call that came cut short (`OutputCut`). */
  'sessions.output': { content: string };
  'sessions.send': Empty;
  'sessions.stopTask': Empty;
  'sessions.transfer': SessionInfo;
  'sessions.undoTo': UndoResult;
  'sessions.upload': UploadState;
  'sessions.update': SessionInfo;
  /** The session tools: only for the token of a code session (scope 'session-tools'), which acts as that session. */
  'sessionTools.list': { sessions: ToolSession[] };
  'sessionTools.read': { text: string };
  /** `queued`: the session was at work, the message starts a turn once it is done. */
  'sessionTools.send': { queued: boolean };
  'sessionTools.ask': ToolAnswer;

  'settings.get': Settings;
  'settings.update': Settings;

  /** The folders ezAI may open, the default first. */
  'folders.get': FolderRoot[];
  'folders.set': FolderRoot[];
  'folders.create': FolderRoot[];
  'folders.browse': FolderListing;
  'startup.get': StartupStatus;
  'startup.set': StartupStatus;

  'tailscale.status': TailscaleStatus;
  /** Applies at once with the Tailscale CLI; fails with the reason in the error's `details` (`TailscaleError`). */
  'tailscale.set': TailscaleStatus;

  'store.delete': Empty;
  /** `value` is whatever JSON was stored under the key; null when there is none. */
  'store.get': { value: unknown };
  'store.list': string[];
  'store.set': Empty;

  'system.stats': SystemStats;

  'tasks.get': TaskInfo;
  'tasks.list': TaskInfo[];
  'tasks.start': TaskInfo;

  'themes.get': Theme;
  'themes.list': ThemeMeta[];

  /** Resolves when the update is done, or right before the daemon restarts (then `update.applied` has `daemon: true`). */
  'update.apply': UpdateStatus;
  /** Asks origin first (`git fetch origin main`). */
  'update.check': UpdateStatus;
  'update.status': UpdateStatus;

  'usage.summary': UsageRow[];

  'voice.download': VoiceStatus;
  /** Audio of a live stream: 16 kHz mono Int16 PCM in base64. The text comes as `voice.live` events. */
  'voice.liveAudio': Empty;
  /** Ends the sentence being spoken now, without waiting for a pause. */
  'voice.liveFinish': Empty;
  'voice.liveStart': { id: string };
  'voice.liveStop': Empty;
  'voice.remove': VoiceStatus;
  'voice.set': VoiceStatus;
  'voice.status': VoiceStatus;
  /** Each chunk answers with what was received; the last one with the text. */
  'voice.transcribe': VoiceTranscript;
}
export type OpName = keyof OpResults;
