// Ambient types for every file under web/: no imports or exports here, so the names stay global.

// protocol
type Session = import('../../protocol/index.ts').SessionInfo;
type SessionKind = import('../../protocol/index.ts').SessionKind;
type SessionStatus = import('../../protocol/index.ts').SessionStatus;
type SessionMessage = import('../../protocol/index.ts').SessionMessage;
type UndoResult = import('../../protocol/index.ts').UndoResult;
type MessagePart = import('../../protocol/index.ts').MessagePart;
/** One variant of MessagePart, e.g. `MessagePartOf<'tool_use'>`. */
type MessagePartOf<T extends MessagePart['type']> = Extract<MessagePart, { type: T }>;
/** The DOM already owns the name ImageData. */
type ImagePayload = import('../../protocol/index.ts').ImageData;
type AgentTask = import('../../protocol/index.ts').AgentTask;
type AgentTaskStatus = import('../../protocol/index.ts').AgentTaskStatus;
type PermissionMode = import('../../protocol/index.ts').PermissionMode;
type Effort = import('../../protocol/index.ts').Effort;
type Profile = import('../../protocol/index.ts').Profile;
type ProfileType = import('../../protocol/index.ts').ProfileType;
type ProviderStatus = import('../../protocol/index.ts').ProviderStatus;
type ModelOption = import('../../protocol/index.ts').ModelOption;
type KindAvailability = import('../../protocol/index.ts').KindAvailability;
type UnavailableReason = import('../../protocol/index.ts').UnavailableReason;
type FolderRoot = import('../../protocol/index.ts').FolderRoot;
type ApiPreset = import('../../protocol/index.ts').ApiPreset;
type ApiPresetId = import('../../protocol/index.ts').ApiPresetId;
type ApiProtocol = import('../../protocol/index.ts').ApiProtocol;
type ApiCodeCheck = import('../../protocol/index.ts').ApiCodeCheck;
type CodexWireApi = import('../../protocol/index.ts').CodexWireApi;
type LimitWindow = import('../../protocol/index.ts').LimitWindow;
type ProfileLimits = import('../../protocol/index.ts').ProfileLimits;
type UpdateStatus = import('../../protocol/index.ts').UpdateStatus;
type UpdatePhase = import('../../protocol/index.ts').UpdatePhase;
type FileEntry = import('../../protocol/index.ts').FileEntry;
type LocalModel = import('../../protocol/index.ts').LocalModel;
type UsageRow = import('../../protocol/index.ts').UsageRow;
type Routine = import('../../protocol/index.ts').Routine;
type MemoryBlock = import('../../protocol/index.ts').MemoryBlock;
type AccountScope = import('../../protocol/index.ts').AccountScope;
type McpServer = import('../../protocol/index.ts').McpServer;
type McpTestResult = import('../../protocol/index.ts').McpTestResult;
type Skill = import('../../protocol/index.ts').Skill;
type SkillDetail = import('../../protocol/index.ts').SkillDetail;
type SkillHubResult = import('../../protocol/index.ts').SkillHubResult;
type SkillPreview = import('../../protocol/index.ts').SkillPreview;
type StartupStatus = import('../../protocol/index.ts').StartupStatus;
type ComputerStatus = import('../../protocol/index.ts').ComputerStatus;
type ComputerPane = import('../../protocol/index.ts').ComputerPane;
type TailscaleStatus = import('../../protocol/index.ts').TailscaleStatus;
type VoiceStatus = import('../../protocol/index.ts').VoiceStatus;
type MasterSession = import('../../protocol/index.ts').MasterSession;
type MasterView = import('../../protocol/index.ts').MasterView;
type MasterSettings = import('../../protocol/index.ts').MasterSettings;
type MasterEntry = import('../../protocol/index.ts').MasterEntry;
type MasterAction = import('../../protocol/index.ts').MasterAction;
type MasterStatus = import('../../protocol/index.ts').MasterStatus;
type VoiceModelName = import('../../protocol/index.ts').VoiceModelName;
type Device = import('../../protocol/index.ts').Device;
type SavedPrompt = import('../../protocol/index.ts').SavedPrompt;
type TaskInfo = import('../../protocol/index.ts').TaskInfo;
type Agent = import('../../protocol/index.ts').Agent;
type AgentJob = import('../../protocol/index.ts').AgentJob;
type ThemeMeta = import('../../protocol/index.ts').ThemeMeta;
type Theme = import('../../protocol/index.ts').Theme;
type Settings = import('../../protocol/index.ts').Settings;
type Scope = import('../../protocol/index.ts').Scope;
type ErrorCode = import('../../protocol/index.ts').ErrorCode;
type ProtoError = import('../../protocol/index.ts').ProtoError;

type PendingApproval = import('../../protocol/index.ts').PendingApproval;
type ApprovalRule = import('../../protocol/index.ts').ApprovalRule;
type SessionGoal = import('../../protocol/index.ts').SessionGoal;
type SessionDetail = import('../../protocol/index.ts').SessionDetail;
type MessagePage = import('../../protocol/index.ts').MessagePage;
type ContextFill = import('../../protocol/index.ts').ContextFill;
type CommandInfo = import('../../protocol/index.ts').CommandInfo;
type OllamaStatusResult = import('../../protocol/index.ts').OllamaStatusResult;
type StoreModel = import('../../protocol/index.ts').StoreModel;
type ModelCatalogResult = import('../../protocol/index.ts').ModelCatalogResult;
type HfKind = import('../../protocol/index.ts').HfKind;
type HfModel = import('../../protocol/index.ts').HfModel;
type HfBuild = import('../../protocol/index.ts').HfBuild;
type HfBuilds = import('../../protocol/index.ts').HfBuilds;
type ImageModel = import('../../protocol/index.ts').ImageModel;
type ImageStatus = import('../../protocol/index.ts').ImageStatus;
type ImageJob = import('../../protocol/index.ts').ImageJob;
type Picture = import('../../protocol/index.ts').Picture;
type ModelHardware = import('../../protocol/index.ts').ModelHardware;
type OpResults = import('../../protocol/index.ts').OpResults;
type EventPayloads = import('../../protocol/index.ts').EventPayloads;

// client (web/core/ws.js)
type ClientStatus = 'idle' | 'connecting' | 'open' | 'closed' | 'unauthorized';

/** `code` is 4001 when the token was refused on connect. */
interface RequestError extends Error {
  code?: ErrorCode | number;
  details?: unknown;
}

/** Events the client fires itself. */
interface LocalClientEvents {
  status: { status: ClientStatus };
  reconnected: Record<string, never>;
}
type ClientEvents = EventPayloads & LocalClientEvents;
type AnyClientEvent = ClientEvents[keyof ClientEvents];

/** Implemented by EzClient in web/core/ws.js. */
interface Client {
  readonly status: ClientStatus;
  readonly scopes: Scope[];
  readonly clientId?: string;
  connect(): Promise<void>;
  close(): void;
  /** Called when the page or the network is back: a connection that died meanwhile is replaced at once. */
  wake(): void;
  /**
   * Rejects with a RequestError, also when no reply came within `timeoutMs` (default two minutes; 0 waits without limit).
   */
  request<K extends keyof OpResults>(op: K, params?: object, options?: { timeoutMs?: number }): Promise<OpResults[K]>;
  /** Returns the unsubscribe function. '*' receives every event. */
  on<K extends keyof ClientEvents>(ev: K, fn: (e: ClientEvents[K]) => void): () => void;
  on(ev: '*', fn: (e: AnyClientEvent) => void): () => void;
}

// key-value store (web/core/store.js)
type StoreKind = 'daemon' | 'browser' | { url: string };
/** Small JSON values by key; `get` gives null for a missing key. */
interface Store {
  /** The caller checks what it got. */
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}
/** What a new session starts with, kept under the store key 'ui.last'. */
interface LastChoices {
  profileId?: string;
  /** Last model per profile id. */
  models: Record<string, string>;
  /** Last session kind per profile id. */
  kinds?: Record<string, SessionKind>;
  mode?: PermissionMode;
  effort?: Effort;
  cwd?: string;
}
/** `model` and `kind` are stored under the profile. */
type LastChoicesPatch = Partial<Omit<LastChoices, 'models' | 'kinds'>> & { model?: string; kind?: SessionKind };

// app state
/** `set` merges a patch, or what an updater returns, and tells the subscribers. */
interface StateStore<T> {
  get(): T;
  set(patch: Partial<T> | ((state: T) => Partial<T>)): void;
  /** Returns the unsubscribe function. */
  subscribe(fn: (state: T) => void): () => void;
}
interface AppState {
  profiles: Profile[];
  sessions: Session[];
  settings: Settings;
  /** null until the daemon answered. */
  update: UpdateStatus | null;
  /** True while the daemon restarts for an update: a lost connection is expected then. */
  updating: boolean;
  /** The user's memory blocks, in order; null until the daemon answered. */
  memory: MemoryBlock[] | null;
  /** Saved prompts by name, for /name in every composer; null until the daemon answered. */
  prompts: SavedPrompt[] | null;
  /** Computer use on this computer; null until the daemon answered. */
  computer: ComputerStatus | null;
}
type AppStateStore = StateStore<AppState>;

// views
/** web/config.json. */
interface AppConfig {
  store?: StoreKind;
  daemonUrl?: string;
  /** Fixes the theme for this host, whatever the settings say. */
  theme?: string;
}
/** Subscription windows per profile id. */
type LimitsMap = Map<string, LimitWindow[]>;
interface LimitsWatch {
  limits: LimitsMap;
  dispose(): void;
}

/** What every view and mounted component gets from web/app.js. */
interface ViewContext {
  client: Client;
  store: Store;
  state: AppStateStore;
  config: AppConfig;
  reloadLanguage(): Promise<void>;
  reloadTheme(): Promise<void>;
  /** Sets the title row above the view and replaces the actions beside it; an empty title hides the row. */
  setHeader(title: string, ...nodes: (Node | string | null | undefined | false)[]): void;
  /** Shows the account a view works with in the top bar; null clears it. */
  setAccount(node: ChildNode | null): void;
  /** Removes `node` from the top bar if it is still the one shown. */
  clearAccount(node: ChildNode | null): void;
  /** Set once the toast stack exists; puts it back on the page after a redraw of the shell. */
  showNotifications?: () => void;
}
/** Fills `outlet`; may return a cleanup that runs when the route changes. */
// biome-ignore lint/suspicious/noConfusingVoidType: a view may return nothing
type View = (params: Record<string, string>, outlet: HTMLElement, ctx: ViewContext) => void | (() => void);

// h() (web/core/ui.js)
/** null, undefined and false are skipped; arrays are flattened. */
type HChild = Node | string | number | null | undefined | false | readonly HChild[];
/** `currentTarget` is the element the handler was set on. */
type HEvent<E extends Event, El extends Element = HTMLElement> = E & { currentTarget: El };
type HStyle = { [P in keyof CSSStyleDeclaration]?: string | number | null };
type HHandlers<El extends Element = HTMLElement> = {
  [K in keyof HTMLElementEventMap as `on${K}`]?: ((e: HEvent<HTMLElementEventMap[K], El>) => void) | null | false;
};
/**
 * `on<event>` adds a listener, `class` sets className, `style` takes an object or a string, `dataset` an object.
 * Anything else becomes an attribute: true gives an empty one, null, undefined and false leave it out.
 */
type HAttrs<El extends Element = HTMLElement> = HHandlers<El> & {
  class?: string | null | false;
  style?: HStyle | string | null | false;
  dataset?: Record<string, string> | null | false;
  [attr: string]: unknown;
};
type IconName = keyof typeof import('../core/ui.js').ICONS;

// shared controls (web/core)
interface ChoiceRow {
  value?: string | null;
  label?: HChild;
  hint?: HChild;
  /** CSS colour of a dot before the label. */
  dot?: string | null;
  aside?: Node | null;
  disabled?: boolean | null;
  checked?: boolean;
  onSelect?: ((value: unknown, row: ChoiceRow) => void) | null;
}
/** An action under the rows of a choice menu. */
interface ChoiceFooter {
  label: HChild;
  onSelect?: (() => void) | null;
}
interface ChoiceMenuOptions {
  rows: ChoiceRow[];
  footer?: ChoiceFooter[];
  label?: string;
  minWidth?: number;
}

/** `short` is what the button shows; it defaults to the label. */
interface SelectOption {
  value: string;
  label: string;
  short?: string;
  hint?: string;
  dot?: string | null;
  disabled?: boolean;
}
/** A button with `.value` and a bubbling 'change' event like a <select>. */
interface SelectFieldElement extends HTMLButtonElement {
  setOptions(options: SelectOption[]): void;
}
/** Whatever is not listed here becomes an attribute of the button. */
type SelectFieldOptions = Omit<HHandlers<HTMLButtonElement>, 'onchange'> & {
  options?: SelectOption[];
  value?: string;
  variant?: 'field' | 'chip';
  icon?: IconName | null;
  /** Runs for a pick by the user, not when `.value` is set. */
  onchange?: ((this: SelectFieldElement, e: Event) => void) | null;
  [attr: string]: unknown;
};

interface SheetOptions {
  title: string;
  /** Value of data-sheet on the sheet. */
  part?: string;
  body?: HChild;
  foot?: HChild;
  /** Wraps body and foot in a form. */
  onSubmit?: ((e: SubmitEvent) => void) | null;
  /** data-part of that form. */
  formPart?: string | null;
  /** True when closing would throw typed text away; the sheet then asks first. */
  guard?: (() => boolean) | null;
  /** The save on its way, if any: leaving waits for it and stays when it resolves false. */
  saving?: (() => Promise<boolean> | null) | null;
  onClose?: (() => void) | null;
}
interface Sheet {
  body: HTMLDivElement;
  close(): void;
}

/** The payload for the daemon plus an object URL for the preview. */
type PastedImage = ImagePayload & { url: string };
/** A file other than a picture, sent along with a message: `id` once uploaded, `text` when a chat can take it. */
type Attachment = { name: string; size: number; mediaType: string; text: boolean; file?: File; id?: string };
