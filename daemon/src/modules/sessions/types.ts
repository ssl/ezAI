import type {
  AgentTask,
  Effort,
  ImageData,
  PendingApproval,
  PermissionMode,
  SessionDetail,
  SessionInfo,
  SessionKind,
  SessionPlace,
} from '../../../../protocol/index.ts';
import type { OneOff, OneOffResult } from './one-off.ts';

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
  /** Which list the session starts in; default the ordinary one. */
  place?: SessionPlace;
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
  /** The session without its messages; null when there is none. */
  info(id: string): SessionInfo | null;
  /** A browser tool may keep a page of `origin` open without asking the user. */
  pageAllowed(id: string, origin: string): boolean;
  /** The session has computer use switched on. */
  computer(id: string): boolean;
  /** The session runs in bypass, where nothing is asked. */
  bypass(id: string): boolean;
  list(): SessionInfo[];
  /** What a session has going on now, without its messages: the approvals that wait and its subagents and background tasks. */
  activity(id: string): { approvals: PendingApproval[]; tasks: AgentTask[] };
  /** Moves those of `ids` that are in `from` to `to`; one the user put elsewhere stays there. */
  move(ids: string[], from: SessionPlace, to: SessionPlace): void;
  /** Stops the running turn, if any. */
  interrupt(id: string): void;
  /** Answers a pending approval; throws not_found when it is gone. */
  decide(id: string, aid: string, allow: boolean): void;
  /** One prompt to an account outside any session; see ./one-off.ts. */
  oneOff(o: OneOff): Promise<OneOffResult>;
  /** Ends the process a `warm` one-off kept. */
  closeOneOff(o: Pick<OneOff, 'sid' | 'kind' | 'profileId'>): void;
  /** Resolves when the current turn (if any) has finished. */
  wait(id: string): Promise<SessionInfo>;
  /** Resolves once the daemon has picked up the turns that ran when the previous one stopped; only then does a session's status say whether it is at work. */
  reattached: Promise<void>;
}
