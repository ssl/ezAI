import type {
  Effort,
  MessagePage,
  MessagePart,
  PermissionMode,
  SessionInfo,
  SessionKind,
  SessionMessage,
  SessionPlace,
  SessionStatus,
} from '../../../protocol/index.ts';
import type { DB } from '../core/db.ts';
import { migrate, row, rows } from '../core/db.ts';

export interface SessionRow extends SessionInfo {
  sdkSessionId: string | null;
}

const COLS =
  'id, kind, profile_id, model, cwd, title, status, permission_mode, created_at, updated_at, parent_id, transferred_from, background, sdk_session_id, effort, browser, context_used, context_window, archived, auto_compact, computer, hidden';

interface DbRow {
  id: string;
  kind: string;
  profile_id: string;
  model: string;
  cwd: string | null;
  title: string;
  status: string;
  permission_mode: string;
  created_at: string;
  updated_at: string;
  parent_id: string | null;
  transferred_from: string | null;
  background: number;
  sdk_session_id: string | null;
  effort: string | null;
  browser: number;
  context_used: number | null;
  context_window: number | null;
  archived: number;
  auto_compact: number | null;
  computer: number;
  hidden: number;
}

const KINDS: Record<SessionKind, true> = { code: true, chat: true };
const STATUSES: Record<SessionStatus, true> = {
  idle: true,
  running: true,
  waiting_approval: true,
  limit_reached: true,
  error: true,
  done: true,
};
const MODES: Record<PermissionMode, true> = { ask: true, 'accept-edits': true, plan: true, bypass: true };
const EFFORTS: Record<Effort, true> = { default: true, low: true, medium: true, high: true, xhigh: true, max: true };

/** The stored value when it is one this version knows, else `fallback`: a newer version may have written another one. */
function known<T extends string>(values: Record<T, true>, v: string | null, fallback: T): T {
  const is = (x: string): x is T => Object.hasOwn(values, x);
  return v !== null && is(v) ? v : fallback;
}

function fromDb(r: DbRow): SessionRow {
  return {
    id: r.id,
    kind: known(KINDS, r.kind, 'code'),
    profileId: r.profile_id,
    model: r.model,
    cwd: r.cwd,
    title: r.title,
    status: known(STATUSES, r.status, 'idle'),
    // the careful one when in doubt
    permissionMode: known(MODES, r.permission_mode, 'ask'),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    parentId: r.parent_id,
    transferredFrom: r.transferred_from,
    background: !!r.background,
    sdkSessionId: r.sdk_session_id,
    effort: known(EFFORTS, r.effort, 'default'),
    browser: !!r.browser,
    archived: !!r.archived,
    autoCompact: r.auto_compact == null ? null : !!r.auto_compact,
    computer: !!r.computer,
    hidden: !!r.hidden,
    context: r.context_used != null && r.context_window != null ? { used: r.context_used, window: r.context_window } : null,
  };
}

export const placeOf = (r: Pick<SessionInfo, 'archived' | 'hidden'>): SessionPlace =>
  r.hidden ? 'hidden' : r.archived ? 'archive' : 'list';

export function toInfo(r: SessionRow): SessionInfo {
  const { sdkSessionId: _omit, ...info } = r;
  return info;
}

/** How many tool calls are remembered with their message. */
const TOOLS_KEPT = 5000;

const MSG_COLS = 'id, role, parts, model, created_at, meta';
type MsgRow = {
  seq?: number;
  id: string;
  role: SessionMessage['role'];
  parts: string;
  model: string | null;
  created_at: string;
  meta: string | null;
};

/**
 * Where the next turn of a Claude Code session resumes after `sessions.undoTo`: at chain entry `at`, with `dropsTurn` as the
 * prompt of the one turn that is dropped (absent when more turns go). `kept` is the last message that stayed (null: none),
 * `undone` what was taken out, oldest first: it comes back when Claude Code refuses the fork.
 */
export interface PendingFork {
  at: string;
  dropsTurn: string | null;
  kept: string | null;
  undone: SessionMessage[];
}

/** Stands in for the parts of a message whose stored JSON cannot be read, so the gap shows in the conversation. */
const UNREADABLE: MessagePart = { type: 'text', text: '[this message could not be read from the database]' };

export class SessionStore {
  db: DB;
  warn: (msg: string, extra?: object) => void;
  private txDepth = 0;
  constructor(db: DB, warn: (msg: string, extra?: object) => void = (m, e) => console.warn(`[ezai] ${m}`, e ?? '')) {
    this.db = db;
    this.warn = warn;
    migrate(db, [
      {
        name: 'sessions_001',
        sql: `
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, sdk_session_id TEXT, kind TEXT NOT NULL, profile_id TEXT NOT NULL, model TEXT NOT NULL, cwd TEXT,
          title TEXT NOT NULL, status TEXT NOT NULL, permission_mode TEXT NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, parent_id TEXT, transferred_from TEXT, background INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE session_messages (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL, parts TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL
        );
        CREATE INDEX session_messages_sid ON session_messages(session_id);`,
      },
      {
        name: 'sessions_002',
        sql: `
        ALTER TABLE sessions ADD COLUMN effort TEXT NOT NULL DEFAULT 'default';
        ALTER TABLE sessions ADD COLUMN browser INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN context_used INTEGER;
        ALTER TABLE sessions ADD COLUMN context_window INTEGER;`,
      },
      { name: 'sessions_003', sql: "UPDATE sessions SET browser = 1 WHERE kind = 'code';" },
      { name: 'sessions_004', sql: 'ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;' },
      // NULL: as the setting autoCompact says
      { name: 'sessions_005', sql: 'ALTER TABLE sessions ADD COLUMN auto_compact INTEGER;' },
      { name: 'sessions_006', sql: 'ALTER TABLE sessions ADD COLUMN computer INTEGER NOT NULL DEFAULT 0;' },
      { name: 'sessions_007', sql: 'ALTER TABLE sessions ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;' },
      {
        name: 'session_allow_rules_001',
        sql: `
        CREATE TABLE session_allow_rules (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, tool TEXT NOT NULL, scope TEXT NOT NULL,
          PRIMARY KEY (session_id, tool, scope)
        );`,
      },
      {
        // `seq` is the last event of the host that was applied; sessions.recovery marks a turn that continues one that was cut off
        name: 'session_hosts_001',
        sql: `
        CREATE TABLE session_hosts (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          host_id TEXT NOT NULL, pid INTEGER NOT NULL, socket TEXT NOT NULL, proto INTEGER NOT NULL, rev TEXT NOT NULL,
          engine TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, turn_open INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL
        );
        ALTER TABLE sessions ADD COLUMN recovery INTEGER NOT NULL DEFAULT 0;`,
      },
      { name: 'session_messages_002', sql: 'ALTER TABLE session_messages ADD COLUMN meta TEXT;' },
      {
        // parts that came after their message was stored, a row each: rewriting the whole message for every step of a subagent made each step slower than the last
        name: 'session_parts_001',
        sql: `
        CREATE TABLE session_parts (
          seq INTEGER PRIMARY KEY, message_id TEXT NOT NULL REFERENCES session_messages(id) ON DELETE CASCADE, parts TEXT NOT NULL
        );
        CREATE INDEX session_parts_mid ON session_parts(message_id, seq);`,
      },
      {
        // a conversation taken back to an earlier message: where the engine resumes next, and what was taken out of the history
        name: 'session_forks_001',
        sql: `
        CREATE TABLE session_forks (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          at TEXT NOT NULL, drops_turn TEXT, kept TEXT, undone TEXT NOT NULL
        );`,
      },
    ]);
  }

  /** BEGIN IMMEDIATE; a call inside another joins the outer transaction. `fn` must be synchronous: a transaction cannot stay open across an await. */
  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return this.txBody(fn);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = this.txBody(fn);
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private txBody<T>(fn: () => T): T {
    this.txDepth++;
    try {
      const out = fn();
      if (out instanceof Promise) {
        out.catch(() => {}); // its own failure, if any, is not what went wrong here
        throw new Error('SessionStore.tx: the callback must be synchronous');
      }
      return out;
    } finally {
      this.txDepth--;
    }
  }

  insert(r: SessionRow): void {
    this.db
      .prepare(`INSERT INTO sessions (${COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        r.id,
        r.kind,
        r.profileId,
        r.model,
        r.cwd,
        r.title,
        r.status,
        r.permissionMode,
        r.createdAt,
        r.updatedAt,
        r.parentId ?? null,
        r.transferredFrom ?? null,
        r.background ? 1 : 0,
        r.sdkSessionId,
        r.effort ?? 'default',
        r.browser ? 1 : 0,
        r.context?.used ?? null,
        r.context?.window ?? null,
        r.archived ? 1 : 0,
        r.autoCompact == null ? null : r.autoCompact ? 1 : 0,
        r.computer ? 1 : 0,
        r.hidden ? 1 : 0,
      );
  }

  get(id: string): SessionRow | null {
    const r = row<DbRow>(this.db, `SELECT ${COLS} FROM sessions WHERE id = ?`, id);
    return r ? fromDb(r) : null;
  }

  list(): SessionRow[] {
    return rows<DbRow>(this.db, `SELECT ${COLS} FROM sessions ORDER BY updated_at DESC, rowid DESC`).map(fromDb);
  }

  /**
   * Code sessions of `profileId` lose their engine's conversation id and context, so the next turn starts the new engine with the
   * history in its prompt; their place in the list stays. Returns their ids.
   */
  forgetEngine(profileId: string): string[] {
    const ids = rows<{ id: string }>(
      this.db,
      "SELECT id FROM sessions WHERE profile_id = ? AND kind = 'code' AND (sdk_session_id IS NOT NULL OR context_used IS NOT NULL)",
      profileId,
    ).map((r) => r.id);
    this.db
      .prepare(
        "UPDATE sessions SET sdk_session_id = NULL, context_used = NULL, context_window = NULL WHERE profile_id = ? AND kind = 'code'",
      )
      .run(profileId);
    return ids;
  }

  /** Always bumps updated_at. */
  patch(
    id: string,
    p: Partial<
      Pick<
        SessionRow,
        | 'title'
        | 'status'
        | 'permissionMode'
        | 'model'
        | 'sdkSessionId'
        | 'effort'
        | 'browser'
        | 'context'
        | 'profileId'
        | 'archived'
        | 'autoCompact'
        | 'computer'
        | 'hidden'
      >
    >,
  ): void {
    const { context, browser, archived, autoCompact, computer, hidden, ...rest } = p;
    const map: Record<string, string> = {
      title: 'title',
      status: 'status',
      permissionMode: 'permission_mode',
      model: 'model',
      sdkSessionId: 'sdk_session_id',
      effort: 'effort',
      profileId: 'profile_id',
    };
    const sets: string[] = ['updated_at = ?'];
    const vals: (string | number | null)[] = [new Date().toISOString()];
    if (browser !== undefined) {
      sets.push('browser = ?');
      vals.push(browser ? 1 : 0);
    }
    if (computer !== undefined) {
      sets.push('computer = ?');
      vals.push(computer ? 1 : 0);
    }
    if (archived !== undefined) {
      sets.push('archived = ?');
      vals.push(archived ? 1 : 0);
    }
    if (hidden !== undefined) {
      sets.push('hidden = ?');
      vals.push(hidden ? 1 : 0);
    }
    if (autoCompact !== undefined) {
      sets.push('auto_compact = ?');
      vals.push(autoCompact == null ? null : autoCompact ? 1 : 0);
    }
    if (context !== undefined) {
      sets.push('context_used = ?', 'context_window = ?');
      vals.push(context?.used ?? null, context?.window ?? null);
    }
    for (const [k, v] of Object.entries(rest)) {
      if (v !== undefined) {
        sets.push(`${map[k]} = ?`);
        vals.push(v);
      }
    }
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  }

  /** Moves a session between the lists. Keeps updated_at: nothing happened in the conversation. */
  setPlace(id: string, place: SessionPlace): void {
    this.db
      .prepare('UPDATE sessions SET archived = ?, hidden = ? WHERE id = ?')
      .run(place === 'archive' ? 1 : 0, place === 'hidden' ? 1 : 0, id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  addMessage(sid: string, m: SessionMessage): void {
    this.db
      .prepare('INSERT INTO session_messages (id, session_id, role, parts, model, created_at, meta) VALUES (?,?,?,?,?,?,?)')
      .run(
        m.id,
        sid,
        m.role,
        JSON.stringify(m.parts),
        m.model ?? null,
        m.createdAt,
        m.switch || m.from ? JSON.stringify({ ...(m.switch ? { switch: m.switch } : {}), ...(m.from ? { from: m.from } : {}) }) : null,
      );
    this.noteTools(m.id, m.parts);
  }

  /** Message `mid` and every later one of the session, oldest first; null when `mid` is no message of it. */
  messagesFrom(sid: string, mid: string): SessionMessage[] | null {
    return this.messagePage(sid, { from: mid })?.messages ?? null;
  }

  /** The messages after `mid` (all of them when null), oldest first. */
  private messagesAfter(sid: string, mid: string | null): SessionMessage[] {
    const seq = mid ? row<{ seq: number }>(this.db, 'SELECT rowid AS seq FROM session_messages WHERE id = ?', mid)?.seq : 0;
    return this.assemble(
      rows<MsgRow>(this.db, `SELECT ${MSG_COLS} FROM session_messages WHERE session_id = ? AND rowid > ? ORDER BY rowid`, sid, seq ?? 0),
    );
  }

  /** Removes message `mid` and every later one of the session. */
  deleteFrom(sid: string, mid: string): void {
    this.db
      .prepare(
        'DELETE FROM session_messages WHERE session_id = ? AND rowid >= (SELECT rowid FROM session_messages WHERE id = ? AND session_id = ?)',
      )
      .run(sid, mid, sid);
  }

  fork(sid: string): PendingFork | null {
    type Row = { at: string; drops_turn: string | null; kept: string | null; undone: string };
    const r = row<Row>(this.db, 'SELECT at, drops_turn, kept, undone FROM session_forks WHERE session_id = ?', sid);
    if (!r) return null;
    let undone: SessionMessage[] = [];
    try {
      const v: unknown = JSON.parse(r.undone);
      if (Array.isArray(v)) undone = v;
    } catch {
      this.warn('stored fork has unreadable messages', { sid });
    }
    return { at: r.at, dropsTurn: r.drops_turn, kept: r.kept, undone };
  }

  setFork(sid: string, f: PendingFork | null): void {
    if (!f) {
      this.db.prepare('DELETE FROM session_forks WHERE session_id = ?').run(sid);
      return;
    }
    this.db
      .prepare('INSERT OR REPLACE INTO session_forks (session_id, at, drops_turn, kept, undone) VALUES (?,?,?,?,?)')
      .run(sid, f.at, f.dropsTurn, f.kept, JSON.stringify(f.undone));
  }

  /** Puts the messages of the pending fork back after the one they followed, before what came since, and forgets the fork. */
  restoreFork(sid: string): boolean {
    return this.tx(() => {
      const f = this.fork(sid);
      if (!f) return false;
      const since = this.messagesAfter(sid, f.kept);
      const del = this.db.prepare('DELETE FROM session_messages WHERE id = ? AND session_id = ?');
      for (const m of since) del.run(m.id, sid);
      for (const m of [...f.undone, ...since]) if (!this.hasMessage(m.id)) this.addMessage(sid, m);
      this.setFork(sid, null);
      return true;
    });
  }

  appendParts(messageId: string, parts: MessagePart[]): void {
    if (!this.hasMessage(messageId)) return;
    this.db.prepare('INSERT INTO session_parts (message_id, parts) VALUES (?, ?)').run(messageId, JSON.stringify(parts));
    this.noteTools(messageId, parts);
  }

  /** Tool call id → its message, for the newest calls: a subagent's steps look for the call that started it, over and over. */
  private toolMessages = new Map<string, string>();
  private noteTools(messageId: string, parts: MessagePart[]): void {
    for (const p of parts) if (p.type === 'tool_use') this.toolMessages.set(p.toolUseId, messageId);
    if (this.toolMessages.size > TOOLS_KEPT)
      for (const k of [...this.toolMessages.keys()].slice(0, TOOLS_KEPT / 2)) this.toolMessages.delete(k);
  }

  /** The message of the session that holds tool call `toolUseId`, or null. */
  messageOfTool(sid: string, toolUseId: string): string | null {
    const known = this.toolMessages.get(toolUseId);
    if (known !== undefined && rows(this.db, 'SELECT 1 FROM session_messages WHERE id = ? AND session_id = ?', known, sid).length)
      return known;
    const has = (parts: MessagePart[]) => parts.some((p) => p.type === 'tool_use' && p.toolUseId === toolUseId);
    const found = rows<{ id: string }>(
      this.db,
      `SELECT id FROM session_messages WHERE session_id = ?1 AND (instr(parts, ?2) > 0
         OR EXISTS (SELECT 1 FROM session_parts WHERE message_id = session_messages.id AND instr(parts, ?2) > 0))
       ORDER BY rowid DESC`,
      sid,
      toolUseId,
    );
    for (const { id } of found)
      if (has(this.message(sid, id)?.parts ?? [])) {
        this.toolMessages.set(toolUseId, id);
        return id;
      }
    return null;
  }

  /** The newest message of the agent, or null. */
  lastAssistant(sid: string): string | null {
    return (
      row<{ id: string }>(
        this.db,
        "SELECT id FROM session_messages WHERE session_id = ? AND role = 'assistant' ORDER BY rowid DESC LIMIT 1",
        sid,
      )?.id ?? null
    );
  }

  /** One corrupt row must not make its whole session unloadable: it becomes a placeholder part, with a warning in the log. */
  private parseParts(messageId: string, json: string): MessagePart[] {
    try {
      const parts: unknown = JSON.parse(json);
      if (Array.isArray(parts)) return parts;
    } catch {
      /* reported below */
    }
    this.warn('stored message has unreadable parts', { messageId });
    return [UNREADABLE];
  }

  messages(sid: string): SessionMessage[] {
    return this.assemble(rows<MsgRow>(this.db, `SELECT ${MSG_COLS} FROM session_messages WHERE session_id = ? ORDER BY rowid`, sid));
  }

  /**
   * The newest `limit` messages (all without it) from message `from` on and older than message `before`, oldest first;
   * `hasMore` says whether older ones exist. Null when `from` or `before` is no message of the session.
   */
  messagePage(sid: string, { limit, before, from }: { limit?: number; before?: string; from?: string }): MessagePage | null {
    const seqOf = (mid: string) =>
      row<{ seq: number }>(this.db, 'SELECT rowid AS seq FROM session_messages WHERE id = ? AND session_id = ?', mid, sid)?.seq;
    const where = ['session_id = ?'];
    const args: (string | number)[] = [sid];
    let upper: number | undefined;
    for (const [mid, op] of [
      [from, '>='],
      [before, '<'],
    ] as const) {
      if (mid === undefined) continue;
      const seq = seqOf(mid);
      if (seq === undefined) return null;
      where.push(`rowid ${op} ?`);
      args.push(seq);
      if (op === '<') upper = seq;
    }
    // rowid DESC LIMIT walks the (session_id) index backwards, so a page costs its own size and not the session's
    const found = rows<MsgRow>(
      this.db,
      `SELECT rowid AS seq, ${MSG_COLS} FROM session_messages WHERE ${where.join(' AND ')} ORDER BY rowid DESC${limit ? ' LIMIT ?' : ''}`,
      ...args,
      ...(limit ? [limit] : []),
    ).reverse();
    const oldest = found[0]?.seq ?? upper;
    const hasMore =
      oldest !== undefined &&
      !!this.db.prepare('SELECT 1 FROM session_messages WHERE session_id = ? AND rowid < ? LIMIT 1').get(sid, oldest);
    return { messages: this.assemble(found), hasMore };
  }

  /** One message of the session, or null. */
  message(sid: string, mid: string): SessionMessage | null {
    const r = row<MsgRow>(this.db, `SELECT ${MSG_COLS} FROM session_messages WHERE id = ? AND session_id = ?`, mid, sid);
    return r ? (this.assemble([r])[0] ?? null) : null;
  }

  /** The messages of these rows, each with the parts that came after it was stored. */
  private assemble(found: MsgRow[]): SessionMessage[] {
    const later = new Map<string, MessagePart[]>();
    for (let i = 0; i < found.length; i += 500) {
      const ids = found.slice(i, i + 500).map((r) => r.id);
      const extra = rows<{ message_id: string; parts: string }>(
        this.db,
        `SELECT message_id, parts FROM session_parts WHERE message_id IN (${ids.map(() => '?').join(',')}) ORDER BY message_id, seq`,
        ...ids,
      );
      for (const e of extra) {
        const list = later.get(e.message_id) ?? [];
        list.push(...this.parseParts(e.message_id, e.parts));
        later.set(e.message_id, list);
      }
    }
    return found.map((r) => {
      const m = this.fromMsgRow(r);
      const extra = later.get(r.id);
      return extra ? { ...m, parts: [...m.parts, ...extra] } : m;
    });
  }

  private fromMsgRow(r: MsgRow): SessionMessage {
    const meta = r.meta ? this.parseMeta(r.meta) : {};
    return {
      id: r.id,
      role: r.role,
      parts: this.parseParts(r.id, r.parts),
      createdAt: r.created_at,
      ...(r.model ? { model: r.model } : {}),
      ...meta,
    };
  }

  private parseMeta(json: string): Pick<SessionMessage, 'switch' | 'from'> {
    const pair = (v: unknown, a: string, b: string): Record<string, string> | null =>
      v && typeof v === 'object' && typeof Reflect.get(v, a) === 'string' && typeof Reflect.get(v, b) === 'string'
        ? { [a]: String(Reflect.get(v, a)), [b]: String(Reflect.get(v, b)) }
        : null;
    try {
      const v: unknown = JSON.parse(json);
      if (!v || typeof v !== 'object') return {};
      const sw = pair(Reflect.get(v, 'switch'), 'from', 'to');
      const from = pair(Reflect.get(v, 'from'), 'sid', 'title');
      return {
        ...(sw ? { switch: { from: sw.from ?? '', to: sw.to ?? '' } } : {}),
        ...(from ? { from: { sid: from.sid ?? '', title: from.title ?? '' } } : {}),
      };
    } catch {
      /* not ours to fail on */
    }
    return {};
  }

  unfinished(): string[] {
    return rows<{ id: string }>(this.db, "SELECT id FROM sessions WHERE status IN ('running', 'waiting_approval')").map((r) => r.id);
  }

  /** Marks the turn that starts now as the automatic continuation of one that was cut off, or as an ordinary one. */
  setRecovery(id: string, on: boolean): void {
    this.db.prepare('UPDATE sessions SET recovery = ? WHERE id = ?').run(on ? 1 : 0, id);
  }

  isRecovery(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM sessions WHERE id = ? AND recovery = 1').get(id);
  }

  /** Id and role of the session's newest message, or null when it has none. */
  lastMessage(sid: string): Pick<SessionMessage, 'id' | 'role'> | null {
    type Last = { id: string; role: SessionMessage['role'] };
    return row<Last>(this.db, 'SELECT id, role FROM session_messages WHERE session_id = ? ORDER BY rowid DESC LIMIT 1', sid) ?? null;
  }

  /** Remembers "allow for this session" for a tool, as far as `scope` reaches (modules/sessions/allow-rules.ts). */
  allowRule(sid: string, tool: string, scope: string): void {
    this.db.prepare('INSERT OR IGNORE INTO session_allow_rules (session_id, tool, scope) VALUES (?, ?, ?)').run(sid, tool, scope);
  }

  allowRules(sid: string, tool: string): string[] {
    type Rule = { scope: string };
    return rows<Rule>(this.db, 'SELECT scope FROM session_allow_rules WHERE session_id = ? AND tool = ?', sid, tool).map((r) => r.scope);
  }

  hasMessage(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM session_messages WHERE id = ?').get(id);
  }
}
