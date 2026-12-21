import type { Effort, ImageData, PermissionMode, SessionDetail, SessionInfo, SessionKind } from '../../../../protocol/index.ts';

export interface CreateParams {
  kind: SessionKind;
  profileId: string;
  model?: string;
  cwd?: string;
  permissionMode?: PermissionMode;
  prompt: string;
  images?: ImageData[];
  /** Ids of finished `sessions.upload`s. */
  attachments?: string[];
  title?: string;
  background?: boolean;
  parentId?: string | null;
  effort?: Effort;
  browser?: boolean;
}

export interface MessageWindow {
  limit?: number;
  before?: string;
  from?: string;
}

export interface SessionsService {
  runningOn(profileId: string): boolean;
  create(p: CreateParams): Promise<SessionInfo>;
  send(id: string, prompt: string, images?: ImageData[]): Promise<void>;
  /** All messages, or the window `limit` and `from` pick (see `SessionStore.messagePage`). */
  get(id: string, window?: MessageWindow): SessionDetail;
  has(id: string): boolean;
  /** A browser tool may keep a page of `origin` open without asking the user. */
  pageAllowed(id: string, origin: string): boolean;
  /** The session has computer use switched on. */
  computer(id: string): boolean;
  /** The session runs in bypass, where nothing is asked. */
  bypass(id: string): boolean;
  list(): SessionInfo[];
  /** Resolves when the current turn (if any) has finished. */
  wait(id: string): Promise<SessionInfo>;
  /** Resolves once the daemon has picked up the turns that ran when the previous one stopped; only then does a session's status say whether it is at work. */
  reattached: Promise<void>;
}
