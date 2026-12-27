// The one owner of the sessions module's mutable state. Nothing lives at module level, so several daemons in one process (tests) do not interfere.

import { join } from 'node:path';
import type {
  AgentTask,
  EventName,
  EventPayloads,
  ImageData,
  MessagePage,
  PendingApproval,
  PermissionMode,
  Scope,
  SessionGoal,
  SessionInfo,
  SessionKind,
  SessionMessage,
  SessionStatus,
} from '../../../../protocol/index.ts';
import type { App, Client, StopMode } from '../../core/app.ts';
import { ProtoErr } from '../../core/app.ts';
import { ezaiHome } from '../../core/config.ts';
import { chatEngineOf, engineOf, PROVIDERS } from '../../lib/providers.ts';
import { createAcpRuntime } from '../../sessions/acp-runtime.ts';
import { createCodexRuntime } from '../../sessions/codex-runtime.ts';
import type { ApprovalDecision, Runtime } from '../../sessions/runtime.ts';
import { type SessionRow, SessionStore, toInfo } from '../../sessions/store.ts';
import type { ProfilesService } from '../profiles.ts';
import type { HostRegistry } from './hosts.ts';
import type { MessageWindow } from './types.ts';
import { Uploads } from './uploads.ts';

export interface LiveTurn {
  ctl: AbortController;
  pending: Map<string, (d: ApprovalDecision) => void>;
  requests: Map<string, PendingApproval>; // for sessions.get (approvals pending before a client attached)
  curMsg: string | null;
  /** The assistant message that is streaming now: what was said so far, and the clients that have been sent all of it. */
  open: { id: string; text: string; thinking: string; seen: Set<Client> } | null;
  /** Sends the streamed text that is held back for a moment. */
  flush(): void;
  done: Promise<void>;
  finish(err?: unknown): void;
  /** The mode a turn keeps to its end because its engine takes the mode only with a new turn (Codex). */
  fixedMode?: PermissionMode;
  /** The session whose message started this turn (session tools): such a turn may not message other sessions itself. */
  from?: string;
}

export interface ProcessControl {
  stopTask(taskId: string): Promise<void>;
  close(): void;
}

export interface SessionsCtx {
  app: App;
  profiles: ProfilesService;
  store: SessionStore;
  lives: Map<string, LiveTurn>; // sid -> running turn
  tasks: Map<string, Map<string, AgentTask>>; // sid -> subagent/background tasks, in memory
  goals: Map<string, SessionGoal>; // sid -> active /goal
  procs: Map<string, ProcessControl>; // sid -> live Claude Code process
  uploads: Uploads;
  stopping: boolean; // daemon shutdown: late callbacks of closing processes must not touch the db
  /** Set by wireSessionHosts; `remote` is null when code sessions run inside the daemon. */
  hosts: HostRegistry | null;
  remote: Runtime | null;
  runtimeFor(kind: SessionKind, profileId: string): Runtime;
  /** The runtime inside this process, also when sessions run in hosts: for a one-off run that belongs to no session. */
  localRuntimeFor(kind: SessionKind, profileId: string): Runtime;
  /** `app.emit`, except inside `atomic`: there the event waits until the transaction is committed. */
  emit<K extends EventName>(ev: K, data: EventPayloads[K], scope?: Scope): void;
  /** Runs `fn` in one database transaction. Clients hear about what it did only once it is committed. */
  atomic<T>(fn: () => T): T;
  /** 'stop' ends every turn and every engine process; 'detach' leaves the session hosts running. */
  shutdown(mode: StopMode): Promise<void>;
}

export function createSessionsContext(app: App): SessionsCtx {
  const profiles = app.service('profiles');
  const store = new SessionStore(app.db, (msg, extra) => app.log.warn(msg, extra));
  const claudeRt = app.engines.claudeCode();
  const codexRt = createCodexRuntime();
  const acpRt = createAcpRuntime();
  const ollamaChatRt = app.engines.chat(() => profiles.ollama());
  const apiChatRt = app.engines.apiChat((id, model) => profiles.apiTarget(id, model));
  /** The events held back by the `atomic` that runs now. */
  let held: Array<() => void> | null = null;

  const ctx: SessionsCtx = {
    app,
    profiles,
    store,
    lives: new Map(),
    tasks: new Map(),
    goals: new Map(),
    procs: new Map(),
    uploads: new Uploads(join(ezaiHome(), 'attachments')),
    stopping: false,
    hosts: null,
    remote: null,
    runtimeFor(kind, profileId) {
      return kind === 'code' && ctx.remote ? ctx.remote : ctx.localRuntimeFor(kind, profileId);
    },
    localRuntimeFor(kind, profileId) {
      const p = profiles.get(profileId);
      if (kind === 'chat') {
        const ce = chatEngineOf(p);
        if (ce === 'ollama') return ollamaChatRt;
        if (ce === 'api') return apiChatRt;
        // Claude Code with no tools, in the daemon: a session host only runs code sessions
        if (ce === 'claude-sdk') return claudeRt;
        throw new ProtoErr('bad_request', `${PROVIDERS[p.type].name} accounts have no chat sessions`);
      }
      const engine = engineOf(p);
      if (engine === 'codex') return codexRt;
      if (engine === 'acp') return acpRt;
      return claudeRt;
    },
    emit(ev, data, scope = 'sessions') {
      if (held) held.push(() => app.emit(ev, data, scope));
      else app.emit(ev, data, scope);
    },
    atomic(fn) {
      if (held) return store.tx(fn);
      const mine: Array<() => void> = [];
      held = mine;
      let out: ReturnType<typeof fn>;
      try {
        out = store.tx(fn);
      } finally {
        held = null;
      }
      for (const send of mine) send();
      return out;
    },
    async shutdown(mode) {
      if (mode === 'detach') {
        // a turn that runs now stays 'running' in the database: the next daemon picks it up or continues it
        ctx.stopping = true;
        ctx.hosts?.detachAll();
      } else {
        // the hosts end their turns themselves, and what they still report is recorded
        await ctx.hosts?.stopAll();
        ctx.stopping = true;
      }
      for (const l of ctx.lives.values()) l.ctl.abort();
      claudeRt.closeAll?.();
      codexRt.closeAll();
      acpRt.closeAll();
      if (mode === 'stop') app.db.exec("UPDATE sessions SET status = 'idle' WHERE status IN ('running', 'waiting_approval')");
    },
  };
  return ctx;
}

export const nowIso = (): string => new Date().toISOString();

export function mustGet(ctx: SessionsCtx, id: string): SessionRow {
  const r = ctx.store.get(id);
  if (!r) throw new ProtoErr('not_found', `unknown session ${id}`);
  return r;
}

/** A cursor that names no message of the session is `not_found`. */
export function messagePage(ctx: SessionsCtx, id: string, window: MessageWindow): MessagePage {
  const page = ctx.store.messagePage(id, window);
  if (!page) throw new ProtoErr('not_found', 'unknown message');
  return page;
}

/** Images longer than this in base64 go out as a reference to a client that asks for `imageRefs`. */
const INLINE_IMAGE = 8_192;

/** With `trim` a tool's output longer than this goes out as its start; the card shows it closed. A subagent's step is closed twice over. */
const OUTPUT_SHOWN = 4_000;
const STEP_OUTPUT_SHOWN = 400;

/** The messages with long tool output cut short, each with a reference that `outputByRef` resolves: `sessionId/messageId/part`. */
export function withShortOutput(sid: string, messages: SessionMessage[]): SessionMessage[] {
  return messages.map((m) => {
    if (!m.parts.some((p) => p.type === 'tool_result')) return m;
    return {
      ...m,
      parts: m.parts.map((p, i) => {
        if (p.type !== 'tool_result') return p;
        const max = p.parentToolUseId ? STEP_OUTPUT_SHOWN : OUTPUT_SHOWN;
        const { length } = p.content;
        // a cut that saves little costs a second request for nothing
        return length > max * 1.5 ? { ...p, content: p.content.slice(0, max), cut: { ref: `${sid}/${m.id}/${i}`, length } } : p;
      }),
    };
  });
}

export function outputByRef(ctx: SessionsCtx, ref: string): string {
  const [sid = '', mid = '', part = ''] = ref.split('/');
  const p = ctx.store.message(sid, mid)?.parts[Number(part)];
  if (p?.type !== 'tool_result') throw new ProtoErr('not_found', 'unknown tool output');
  return p.content;
}

/** The messages with their larger images replaced by a reference that `imageByRef` resolves: `sessionId/messageId/part[/image]`. */
export function withImageRefs(sid: string, messages: SessionMessage[]): SessionMessage[] {
  const slim = (im: ImageData, ref: string): ImageData => (im.data.length > INLINE_IMAGE ? { mediaType: im.mediaType, data: '', ref } : im);
  return messages.map((m) => ({
    ...m,
    parts: m.parts.map((p, i) => {
      if (p.type === 'image') return { ...p, ...slim(p, `${sid}/${m.id}/${i}`) };
      if (p.type === 'tool_result' && p.images?.length)
        return { ...p, images: p.images.map((im, j) => slim(im, `${sid}/${m.id}/${i}/${j}`)) };
      return p;
    }),
  }));
}

export function imageByRef(ctx: SessionsCtx, ref: string): ImageData {
  const [sid = '', mid = '', part = '', image] = ref.split('/');
  const p = ctx.store.message(sid, mid)?.parts[Number(part)];
  const im = p?.type === 'image' ? p : p?.type === 'tool_result' && image !== undefined ? p.images?.[Number(image)] : undefined;
  if (!im?.data) throw new ProtoErr('not_found', 'unknown image');
  return { mediaType: im.mediaType, data: im.data };
}

/** How many subagents and background tasks of a session are at work. */
export const workersOf = (ctx: SessionsCtx, id: string): number =>
  [...(ctx.tasks.get(id)?.values() ?? [])].filter((t) => t.status === 'running' || t.status === 'pending').length;

/** The client is told when the running turn still uses another mode than the one the session is set to. */
export function sessionInfo(ctx: SessionsCtx, r: SessionRow): SessionInfo {
  const fixed = ctx.lives.get(r.id)?.fixedMode;
  const workers = workersOf(ctx, r.id);
  return {
    ...toInfo(r),
    ...(fixed && fixed !== r.permissionMode ? { turnPermissionMode: fixed } : {}),
    ...(workers ? { workers } : {}),
  };
}

export function emitUpdated(ctx: SessionsCtx, id: string): SessionInfo | null {
  const r = ctx.store.get(id);
  if (!r) return null;
  const session = sessionInfo(ctx, r);
  ctx.emit('session.updated', { session }, 'sessions');
  ctx.app.bus.emit('session.updated', { session });
  return session;
}

export function setStatus(ctx: SessionsCtx, id: string, status: SessionStatus): void {
  ctx.store.patch(id, { status });
  emitUpdated(ctx, id);
}
