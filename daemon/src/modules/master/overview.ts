// The picture the Master screen shows of every session: its status, the tool it uses, its task list, what waits for an
// answer and its workers. Kept up to date from the events the sessions broadcast, so no client has to follow them all.
import type {
  AgentTask,
  EventName,
  EventPayloads,
  MasterSession,
  MasterTool,
  SessionInfo,
  SessionStatus,
} from '../../../../protocol/index.ts';
import type { App } from '../../core/app.ts';
import { errText } from '../../lib/errors.ts';
import { isRecord } from '../../lib/guards.ts';
import type { SessionsService } from '../sessions.ts';
import { oneLine } from './planner.ts';

/** A worker that ended stays on the screen this long. */
export const WORKER_KEPT_MS = 15 * 60_000;
const MAX_WORKERS = 16;
/** Changes of one session within this time go out as one event. */
const SETTLE_MS = 100;

const DETAIL_KEYS = ['command', 'file_path', 'path', 'url', 'pattern', 'query', 'description', 'prompt', 'message', 'title'];

/** One line of what a tool was given: its command, file, address or text. */
export function toolDetail(input: unknown): string {
  if (!isRecord(input)) return '';
  for (const k of DETAIL_KEYS) {
    const v = input[k];
    if (typeof v === 'string' && v.trim()) return oneLine(v);
  }
  const first = Object.values(input).find((v) => typeof v === 'string' && v.trim());
  return typeof first === 'string' ? oneLine(first) : '';
}

/** The steps of a task list as TodoWrite gets it. */
function stepsOf(input: unknown): { done: number; total: number } | null {
  const todos = isRecord(input) && Array.isArray(input.todos) ? input.todos : null;
  if (!todos?.length) return null;
  return { done: todos.filter((t) => isRecord(t) && t.status === 'completed').length, total: todos.length };
}

const atWork = (s: SessionStatus) => s === 'running' || s === 'waiting_approval';

interface Track {
  status: SessionStatus;
  turnStartedAt: string | null;
  turnEndedAt: string | null;
  action: MasterTool | null;
  steps: { done: number; total: number } | null;
}

export interface Overview {
  list(): MasterSession[];
  of(id: string): MasterSession | null;
  stop(): void;
}

export function createOverview(app: App, sessions: SessionsService, changed: (s: MasterSession) => void): Overview {
  const tracks = new Map<string, Track>();
  const timers = new Map<string, NodeJS.Timeout>();

  const track = (s: SessionInfo): Track => {
    let t = tracks.get(s.id);
    if (!t) {
      // seen for the first time: a turn that runs began at the session's last change, as near as is known
      t = {
        status: s.status,
        turnStartedAt: atWork(s.status) ? s.updatedAt : null,
        turnEndedAt: atWork(s.status) ? null : s.updatedAt,
        action: null,
        steps: null,
      };
      tracks.set(s.id, t);
    }
    return t;
  };

  const workers = (tasks: AgentTask[]): AgentTask[] => {
    const now = Date.now();
    return tasks
      .filter((t) => !t.endedAt || now - Date.parse(t.endedAt) < WORKER_KEPT_MS)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .slice(-MAX_WORKERS);
  };

  const build = (s: SessionInfo): MasterSession => {
    const t = track(s);
    const { approvals, tasks } = sessions.activity(s.id);
    return {
      id: s.id,
      title: s.title,
      kind: s.kind,
      profileId: s.profileId,
      model: s.model,
      status: s.status,
      updatedAt: s.updatedAt,
      turnStartedAt: t.turnStartedAt,
      turnEndedAt: t.turnEndedAt,
      action: t.action,
      steps: t.steps,
      approvals: approvals.map((a) => ({ aid: a.aid, tool: a.tool, detail: toolDetail(a.input) })),
      workers: workers(tasks),
    };
  };

  const shown = () => sessions.list().filter((s) => !s.archived && !s.hidden);
  const of = (id: string): MasterSession | null => {
    const s = sessions.info(id);
    return s && !s.archived && !s.hidden ? build(s) : null;
  };

  /** Set when the daemon stops: what its sessions still report as they end is for nobody. */
  let stopped = false;
  const touch = (sid: string) => {
    if (stopped || timers.has(sid)) return;
    const timer = setTimeout(() => {
      timers.delete(sid);
      // on a timer nobody catches: a client whose connection breaks while it is told must not take the daemon down
      try {
        const s = of(sid);
        if (s) changed(s);
      } catch (e) {
        app.log.warn('could not tell a change of the master overview', { session: sid, error: errText(e) });
      }
    }, SETTLE_MS);
    timer.unref();
    timers.set(sid, timer);
  };

  const on = <K extends EventName>(ev: EventName, data: unknown, name: K, fn: (e: EventPayloads[K]) => void) => {
    if (ev === name) fn(data as EventPayloads[K]);
  };
  app.tap((ev, data) => {
    on(ev, data, 'session.updated', ({ session }) => {
      const t = track(session);
      const now = new Date().toISOString();
      if (atWork(session.status) && !atWork(t.status)) {
        t.turnStartedAt = now;
        t.turnEndedAt = null;
        t.action = null;
      } else if (!atWork(session.status) && atWork(t.status)) t.turnEndedAt = now;
      t.status = session.status;
      touch(session.id);
    });
    on(ev, data, 'session.tool', ({ sid, part }) => {
      // what a subagent uses shows on its worker, not on the session
      if (part.type !== 'tool_use' || part.parentToolUseId) return;
      const t = tracks.get(sid);
      if (!t) return;
      const steps = part.name === 'TodoWrite' ? stepsOf(part.input) : null;
      if (steps) t.steps = steps;
      else t.action = { tool: part.name, detail: toolDetail(part.input) };
      touch(sid);
    });
    on(ev, data, 'session.task', ({ sid }) => touch(sid));
    on(ev, data, 'session.approval', ({ sid }) => touch(sid));
    on(ev, data, 'session.deleted', ({ id }) => {
      tracks.delete(id);
      const timer = timers.get(id);
      if (timer) clearTimeout(timer);
      timers.delete(id);
    });
  });

  return {
    list: () => shown().map(build),
    of,
    stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
