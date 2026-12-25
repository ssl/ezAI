import {
  PERMISSION_MODES,
  type PermissionMode,
  type Routine,
  SESSION_PLACES,
  type SessionPlace,
  type TaskInfo,
} from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Module } from '../core/app.ts';
import { ProtoErr } from '../core/app.ts';
import { migrate, row, rows } from '../core/db.ts';
import { nextRun, validate as validateCron } from '../lib/cron.ts';
import { errText } from '../lib/errors.ts';
import { requireCode } from './sessions/availability.ts';

export interface RoutinesService {
  enabledOn(profileId: string): boolean;
  /** Starts every enabled routine whose nextRunAt <= `at` (default: now), then reschedules. */
  triggerDue(at?: Date): Promise<TaskInfo[]>;
  /** Honours the routine's concurrency policy; null when skipped. */
  runNow(id: string): Promise<TaskInfo | null>;
}

interface Row {
  id: string;
  name: string;
  cron: string;
  enabled: number;
  profile_id: string;
  model: string | null;
  cwd: string | null;
  prompt: string;
  permission_mode: PermissionMode;
  concurrency: 'skip' | 'queue';
  sessions: SessionPlace;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
}

interface RoutineParams {
  name: string;
  cron: string;
  enabled?: boolean;
  profileId: string;
  model?: string;
  cwd?: string;
  prompt: string;
  permissionMode?: PermissionMode;
  concurrency?: 'skip' | 'queue';
  sessions?: SessionPlace;
}

const MAX_TIMER_MS = 3_600_000;
const toRoutine = (r: Row): Routine => ({
  id: r.id,
  name: r.name,
  cron: r.cron,
  enabled: !!r.enabled,
  profileId: r.profile_id,
  ...(r.model ? { model: r.model } : {}),
  ...(r.cwd ? { cwd: r.cwd } : {}),
  prompt: r.prompt,
  permissionMode: r.permission_mode,
  concurrency: r.concurrency,
  sessions: r.sessions,
  lastRunAt: r.last_run_at,
  nextRunAt: r.next_run_at,
});

export const routinesModule: Module = {
  name: 'routines',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'routines_001',
        sql: `
      CREATE TABLE routines (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, cron TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, profile_id TEXT NOT NULL,
        model TEXT, cwd TEXT, prompt TEXT NOT NULL, permission_mode TEXT NOT NULL DEFAULT 'plan', concurrency TEXT NOT NULL DEFAULT 'skip',
        last_run_at TEXT, next_run_at TEXT, created_at TEXT NOT NULL);`,
      },
      { name: 'routines_002', sql: "ALTER TABLE routines ADD COLUMN sessions TEXT NOT NULL DEFAULT 'list';" },
    ]);
    const tasks = () => app.service('tasks');
    const profiles = () => app.service('profiles');
    const clock = (): Date => new Date();

    const getRow = (id: string) => row<Row>(app.db, 'SELECT * FROM routines WHERE id = ?', id);
    const must = (id: string): Row => {
      const r = getRow(id);
      if (!r) throw new ProtoErr('not_found', `unknown routine ${id}`);
      return r;
    };
    const computeNext = (cron: string, enabled: boolean, from: Date): string | null =>
      enabled ? (nextRun(cron, from)?.toISOString() ?? null) : null;

    // missed runs are not caught up: everything is rescheduled from "now"
    for (const r of rows<Row>(app.db, 'SELECT * FROM routines')) {
      app.db.prepare('UPDATE routines SET next_run_at = ? WHERE id = ?').run(computeNext(r.cron, !!r.enabled, clock()), r.id);
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    function schedule(): void {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (stopped) return; // a run that ends after the daemon stopped must not arm the timer again
      const r = row<{ n: string | null }>(
        app.db,
        'SELECT MIN(next_run_at) AS n FROM routines WHERE enabled = 1 AND next_run_at IS NOT NULL',
      );
      if (!r?.n) return;
      const delay = Math.max(0, Math.min(MAX_TIMER_MS, new Date(r.n).getTime() - clock().getTime()));
      timer = setTimeout(() => {
        timer = null;
        service.triggerDue().catch((e) => app.log.error('routine scheduler failed', { error: String(e) }));
      }, delay);
      timer.unref?.();
    }
    app.onStop(() => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    });

    const emitUpdated = (id: string) => {
      const r = getRow(id);
      if (r) app.emit('routine.updated', { routine: toRoutine(r) }, 'sessions');
    };

    function params(r: Row) {
      return {
        profileId: r.profile_id,
        model: r.model ?? undefined,
        cwd: r.cwd ?? undefined,
        prompt: r.prompt,
        permissionMode: r.permission_mode,
        routineId: r.id,
        title: r.name,
        // of a routine deleted while its run was queued
        place: () => getRow(r.id)?.sessions ?? (r.sessions === 'hidden' ? 'archive' : r.sessions),
      };
    }

    async function fire(r: Row): Promise<TaskInfo | null> {
      const active = tasks().active(r.id);
      if (!active) return tasks().start(params(r));
      if (r.concurrency === 'skip') return null;
      return tasks().queue(params(r), tasks().finished(active.id));
    }

    const service: RoutinesService = {
      enabledOn: (profileId) => !!app.db.prepare('SELECT 1 FROM routines WHERE enabled = 1 AND profile_id = ? LIMIT 1').get(profileId),
      async runNow(id) {
        const r = must(id);
        const task = await fire(r); // errors (bad cwd/profile) propagate to the caller
        if (task) {
          app.db.prepare('UPDATE routines SET last_run_at = ? WHERE id = ?').run(clock().toISOString(), id);
          emitUpdated(id);
        }
        return task;
      },
      async triggerDue(at) {
        const when = at ?? clock();
        const due = rows<Row>(
          app.db,
          'SELECT * FROM routines WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at',
          when.toISOString(),
        );
        const started: TaskInfo[] = [];
        for (const r of due) {
          // advance first so a slow/failed start can never cause a double fire
          app.db.prepare('UPDATE routines SET next_run_at = ? WHERE id = ?').run(computeNext(r.cron, true, when), r.id);
          try {
            const task = await fire(r);
            if (task) {
              started.push(task);
              app.db.prepare('UPDATE routines SET last_run_at = ? WHERE id = ?').run(when.toISOString(), r.id);
            }
          } catch (e) {
            app.log.warn('routine failed to start', { routine: r.id, error: errText(e) });
            started.push(tasks().fail(params(r), errText(e)));
            app.db.prepare('UPDATE routines SET last_run_at = ? WHERE id = ?').run(when.toISOString(), r.id);
          }
          emitUpdated(r.id);
        }
        schedule();
        return started;
      },
    };
    app.services.routines = service;
    schedule();

    const id = S.str({ minLength: 1, maxLength: 64 });
    const fields = {
      name: S.str({ minLength: 1, maxLength: 200 }),
      cron: S.str({ minLength: 1, maxLength: 100 }),
      enabled: S.optBool(),
      profileId: S.str({ minLength: 1, maxLength: 64 }),
      model: S.optStr({ maxLength: 200 }),
      cwd: S.optStr({ maxLength: 1000 }),
      prompt: S.str({ minLength: 1, maxLength: 100_000 }),
      permissionMode: S.optStr({ enum: PERMISSION_MODES }),
      concurrency: S.optStr({ enum: ['skip', 'queue'] }),
      sessions: S.optStr({ enum: SESSION_PLACES }),
    };
    const checkCron = (cron: string) => {
      const e = validateCron(cron);
      if (e) throw new ProtoErr('bad_request', `invalid cron: ${e}`);
    };
    const checkProfile = (pid: string) => {
      profiles().get(pid);
    };
    const nz = (v: string | undefined | null) => (v ? v : null);

    app.op('routines.list', {
      scope: 'sessions',
      handler: () => rows<Row>(app.db, 'SELECT * FROM routines ORDER BY created_at, rowid').map(toRoutine),
    });

    app.op('routines.create', {
      scope: 'sessions',
      params: S.obj(fields),
      audit: (p: { name: string; cron: string }) => `create routine "${p.name}" (${p.cron})`,
      handler: async (p: RoutineParams) => {
        checkCron(p.cron);
        checkProfile(p.profileId);
        await requireCode(profiles(), p.profileId, p.model);
        const rid = app.newId();
        const enabled = p.enabled ?? true;
        app.db
          .prepare(`INSERT INTO routines (id, name, cron, enabled, profile_id, model, cwd, prompt, permission_mode, concurrency, sessions, next_run_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            rid,
            p.name,
            p.cron.trim(),
            enabled ? 1 : 0,
            p.profileId,
            nz(p.model),
            nz(p.cwd),
            p.prompt,
            p.permissionMode ?? 'plan',
            p.concurrency ?? 'skip',
            p.sessions ?? 'list',
            computeNext(p.cron, enabled, clock()),
            new Date().toISOString(),
          );
        schedule();
        emitUpdated(rid);
        return toRoutine(must(rid));
      },
    });

    app.op('routines.update', {
      scope: 'sessions',
      params: S.obj({ id, ...S.partial(fields) }),
      audit: (p: { id: string }) => `update routine ${p.id}`,
      handler: async (p: { id: string } & Partial<RoutineParams>) => {
        const cur = must(p.id);
        if (p.cron !== undefined) checkCron(p.cron);
        if (p.profileId !== undefined) checkProfile(p.profileId);
        if (p.profileId !== undefined || 'model' in p)
          await requireCode(profiles(), p.profileId ?? cur.profile_id, 'model' in p ? p.model : cur.model);
        const next = {
          name: p.name ?? cur.name,
          cron: (p.cron ?? cur.cron).trim(),
          enabled: p.enabled ?? !!cur.enabled,
          profile_id: p.profileId ?? cur.profile_id,
          model: 'model' in p ? nz(p.model) : cur.model,
          cwd: 'cwd' in p ? nz(p.cwd) : cur.cwd,
          prompt: p.prompt ?? cur.prompt,
          permission_mode: p.permissionMode ?? cur.permission_mode,
          concurrency: p.concurrency ?? cur.concurrency,
          sessions: p.sessions ?? cur.sessions,
        };
        const scheduleChanged = next.cron !== cur.cron || next.enabled !== !!cur.enabled;
        app.db
          .prepare(
            `UPDATE routines SET name=?, cron=?, enabled=?, profile_id=?, model=?, cwd=?, prompt=?, permission_mode=?, concurrency=?, sessions=?, next_run_at=? WHERE id=?`,
          )
          .run(
            next.name,
            next.cron,
            next.enabled ? 1 : 0,
            next.profile_id,
            next.model,
            next.cwd,
            next.prompt,
            next.permission_mode,
            next.concurrency,
            next.sessions,
            scheduleChanged ? computeNext(next.cron, next.enabled, clock()) : cur.next_run_at,
            p.id,
          );
        // its earlier sessions come along
        if (next.sessions !== cur.sessions) app.service('sessions').move(tasks().sessionsOf(p.id), cur.sessions, next.sessions);
        schedule();
        emitUpdated(p.id);
        return toRoutine(must(p.id));
      },
    });

    app.op('routines.delete', {
      scope: 'sessions',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `delete routine ${p.id}`,
      handler: ({ id }: { id: string }) => {
        must(id);
        app.db.prepare('DELETE FROM routines WHERE id = ?').run(id);
        // with the routine gone nothing leads to its hidden sessions any more
        app.service('sessions').move(tasks().sessionsOf(id), 'hidden', 'archive');
        schedule();
        app.emit('routine.deleted', { id }, 'sessions');
        return {};
      },
    });

    app.op('routines.run', {
      scope: 'sessions',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `run routine ${p.id} now`,
      handler: async ({ id }: { id: string }) => {
        const task = await service.runNow(id);
        return task ?? { skipped: true };
      },
    });
  },
};
