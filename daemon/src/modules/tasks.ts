import { PERMISSION_MODES, type PermissionMode, type SessionPlace, type TaskInfo } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Module } from '../core/app.ts';
import { ProtoErr } from '../core/app.ts';
import { migrate, row, rows } from '../core/db.ts';
import { errText } from '../lib/errors.ts';

export interface TaskStartParams {
  profileId: string;
  model?: string;
  cwd?: string;
  prompt: string;
  permissionMode?: PermissionMode;
  routineId?: string | null;
  title?: string;
  agentId?: string;
  /** Which list the session goes in, asked when it starts: a queued task may wait a while. */
  place?: () => SessionPlace;
}

export interface TasksService {
  /** Resolves once the session is running. */
  start(p: TaskStartParams): Promise<TaskInfo>;
  /** The task starts after `after` settles. */
  queue(p: TaskStartParams, after: Promise<unknown>): TaskInfo;
  /** Records a task that failed before it could start (e.g. invalid cwd). */
  fail(p: TaskStartParams, message: string): TaskInfo;
  get(id: string): TaskInfo | null;
  /** Task of a routine that is queued or running, if any. */
  active(routineId: string): TaskInfo | null;
  /** The sessions the runs of a routine started, also deleted ones. */
  sessionsOf(routineId: string): string[];
  /** Resolves with the final task once it is done/error. */
  finished(id: string): Promise<TaskInfo>;
}

interface Row {
  id: string;
  session_id: string | null;
  routine_id: string | null;
  agent_id: string | null;
  status: TaskInfo['status'];
  started_at: string | null;
  ended_at: string | null;
  summary: string | null;
}

function toTask(r: Row): TaskInfo {
  return {
    id: r.id,
    sessionId: r.session_id ?? '',
    routineId: r.routine_id,
    ...(r.agent_id ? { agentId: r.agent_id } : {}),
    status: r.status,
    ...(r.started_at ? { startedAt: r.started_at } : {}),
    ...(r.ended_at ? { endedAt: r.ended_at } : {}),
    ...(r.summary ? { summary: r.summary } : {}),
  };
}

export function truncate(s: string, n = 300): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** The text of the last assistant message of a session that has any ('' when there is none, or the session is gone). */
export function lastAssistantText(app: App, sid: string): string {
  try {
    // it is nearly always among the newest: the whole history is only read when it is not
    for (const limit of [10, undefined]) {
      const { messages, hasMore } = app.service('sessions').get(sid, { limit });
      for (const message of messages.toReversed()) {
        if (message.role !== 'assistant') continue;
        const text = message.parts
          .flatMap((p) => (p.type === 'text' ? [p.text] : []))
          .join('\n')
          .trim();
        if (text) return text;
      }
      if (!hasMore) break;
    }
  } catch {
    /* session gone */
  }
  return '';
}

export const tasksModule: Module = {
  name: 'tasks',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'tasks_001',
        sql: `
      CREATE TABLE tasks (id TEXT PRIMARY KEY, session_id TEXT, routine_id TEXT, status TEXT NOT NULL, started_at TEXT, ended_at TEXT, summary TEXT);
      CREATE INDEX tasks_routine ON tasks(routine_id);
      CREATE INDEX tasks_started ON tasks(started_at);`,
      },
      { name: 'tasks_002', sql: 'ALTER TABLE tasks ADD COLUMN agent_id TEXT;' },
    ]);
    const sessions = () => app.service('sessions');
    const now = () => new Date().toISOString();
    const waiters = new Map<string, Promise<TaskInfo>>();
    // turns end at a stop without having finished, so a running task is left as it is for the next daemon
    let stopped = false;
    app.onStop(() => {
      stopped = true;
    });

    // whether a task an earlier daemon left is still at work is known once the sessions module has picked up its sessions
    const left = rows<Row>(app.db, "SELECT * FROM tasks WHERE status IN ('queued', 'running')");
    // null for a session that was deleted meanwhile: a task without one must not keep the daemon from starting
    const statusOf = (sid: string) => {
      try {
        return sessions().info(sid)?.status ?? null;
      } catch {
        return null;
      }
    };
    app.onStart(async () => {
      await sessions().reattached;
      for (const r of left) {
        const status = r.status === 'running' && r.session_id ? statusOf(r.session_id) : null;
        if (r.session_id && (status === 'running' || status === 'waiting_approval')) track(r.id, r.session_id);
        else
          app.db
            .prepare("UPDATE tasks SET status = 'error', ended_at = ?, summary = 'interrupted by daemon restart' WHERE id = ?")
            .run(now(), r.id);
      }
    });

    const getRow = (id: string) => row<Row>(app.db, 'SELECT * FROM tasks WHERE id = ?', id);
    const get = (id: string): TaskInfo | null => {
      const r = getRow(id);
      return r ? toTask(r) : null;
    };
    const must = (id: string): TaskInfo => {
      const t = get(id);
      if (!t) throw new ProtoErr('not_found', `unknown task ${id}`);
      return t;
    };
    const publish = (id: string, done = false): TaskInfo => {
      const task = must(id);
      app.emit('task.updated', { task }, 'sessions');
      if (done) app.emit('task.done', { task }, 'sessions');
      app.bus.emit(done ? 'task.done' : 'task.updated', { task });
      return task;
    };
    const finish = (id: string, status: 'done' | 'error', summary: string) => {
      app.db.prepare('UPDATE tasks SET status = ?, ended_at = ?, summary = ? WHERE id = ?').run(status, now(), truncate(summary), id);
      return publish(id, true);
    };

    function track(taskId: string, sid: string): void {
      const p = (async () => {
        try {
          const s = await sessions().wait(sid);
          if (stopped) return must(taskId);
          const text = lastAssistantText(app, sid);
          if (s.status === 'error' || s.status === 'limit_reached') return finish(taskId, 'error', text || s.status);
          return finish(taskId, 'done', text);
        } catch (e) {
          return stopped ? must(taskId) : finish(taskId, 'error', errText(e));
        }
      })().finally(() => waiters.delete(taskId));
      waiters.set(taskId, p);
    }

    async function launch(taskId: string, p: TaskStartParams): Promise<void> {
      const s = await sessions().create({
        kind: 'code',
        profileId: p.profileId,
        model: p.model,
        cwd: p.cwd,
        prompt: p.prompt,
        title: p.title,
        permissionMode: p.permissionMode ?? 'plan',
        background: true,
        place: p.place?.(),
      });
      app.db.prepare("UPDATE tasks SET session_id = ?, status = 'running', started_at = ? WHERE id = ?").run(s.id, now(), taskId);
      publish(taskId);
      track(taskId, s.id);
    }
    const insert = (
      p: TaskStartParams,
      status: TaskInfo['status'],
      extra: { startedAt?: string; endedAt?: string; summary?: string } = {},
    ): string => {
      const id = app.newId();
      app.db
        .prepare(
          'INSERT INTO tasks (id, session_id, routine_id, agent_id, status, started_at, ended_at, summary) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)',
        )
        .run(id, p.routineId ?? null, p.agentId ?? null, status, extra.startedAt ?? null, extra.endedAt ?? null, extra.summary ?? null);
      return id;
    };

    const service: TasksService = {
      async start(p) {
        // the row is there while the session starts; a launch that fails (unknown profile, bad cwd) takes it away again and the caller gets the typed error
        const id = insert(p, 'running', { startedAt: now() });
        try {
          await launch(id, p);
        } catch (e) {
          app.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
          throw e;
        }
        return must(id);
      },
      queue(p, after) {
        const id = insert(p, 'queued');
        publish(id);
        const q = after
          .catch(() => {})
          .then(async () => {
            try {
              await launch(id, p);
            } catch (e) {
              finish(id, 'error', errText(e));
            }
          });
        waiters.set(
          id,
          q.then(() => must(id)),
        ); // replaced by track() once launched
        return must(id);
      },
      fail(p, message) {
        const t = now();
        const id = insert(p, 'error', { startedAt: t, endedAt: t, summary: truncate(message) });
        return publish(id, true);
      },
      get,
      active(routineId) {
        const r = row<Row>(
          app.db,
          "SELECT * FROM tasks WHERE routine_id = ? AND status IN ('queued', 'running') ORDER BY rowid DESC LIMIT 1",
          routineId,
        );
        return r ? toTask(r) : null;
      },
      sessionsOf: (routineId) =>
        rows<{ session_id: string }>(app.db, 'SELECT session_id FROM tasks WHERE routine_id = ? AND session_id IS NOT NULL', routineId).map(
          (r) => r.session_id,
        ),
      async finished(id) {
        // queued tasks swap their waiter once launched; loop until terminal
        for (;;) {
          if (stopped) throw new ProtoErr('unavailable', 'ezAI is stopping');
          const t = get(id);
          if (!t) throw new ProtoErr('not_found', `unknown task ${id}`);
          if (t.status === 'done' || t.status === 'error') return t;
          const w = waiters.get(id);
          if (w) await w;
          else await new Promise((r) => setTimeout(r, 20));
        }
      },
    };
    app.services.tasks = service;

    const startSchema = S.obj({
      profileId: S.str({ minLength: 1, maxLength: 64 }),
      model: S.optStr({ maxLength: 200 }),
      cwd: S.optStr({ maxLength: 1000 }),
      prompt: S.str({ minLength: 1, maxLength: 100_000 }),
      permissionMode: S.optStr({ enum: PERMISSION_MODES }),
      title: S.optStr({ maxLength: 200 }),
    });

    app.op('tasks.list', {
      scope: 'sessions',
      params: S.obj({
        routineId: S.optStr({ maxLength: 64 }),
        status: S.optStr({ enum: ['queued', 'running', 'done', 'error'] }),
        limit: S.optInt({ minimum: 1, maximum: 500 }),
      }),
      handler: (p: { routineId?: string; status?: string; limit?: number }) => {
        const where: string[] = [];
        const args: (string | number)[] = [];
        if (p.routineId) {
          where.push('routine_id = ?');
          args.push(p.routineId);
        }
        if (p.status) {
          where.push('status = ?');
          args.push(p.status);
        }
        args.push(p.limit ?? 50);
        const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY COALESCE(started_at, '9') DESC, rowid DESC LIMIT ?`;
        return rows<Row>(app.db, sql, ...args).map(toTask);
      },
    });
    app.op('tasks.get', {
      scope: 'sessions',
      params: S.obj({ id: S.str({ minLength: 1, maxLength: 64 }) }),
      handler: ({ id }: { id: string }) => must(id),
    });
    app.op('tasks.start', {
      scope: 'sessions',
      params: startSchema,
      audit: (p: TaskStartParams) => `start background task (profile ${p.profileId}, mode ${p.permissionMode ?? 'plan'})`,
      handler: (p: TaskStartParams) => service.start(p),
    });
  },
};
