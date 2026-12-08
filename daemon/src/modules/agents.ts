import { type Agent, type AgentJob, PERMISSION_MODES, type PermissionMode } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Module } from '../core/app.ts';
import { ProtoErr } from '../core/app.ts';
import { migrate, row, rows } from '../core/db.ts';
import { errText } from '../lib/errors.ts';
import { requireCode } from './sessions/availability.ts';
import { lastAssistantText } from './tasks.ts';

interface AgentRow {
  id: string;
  name: string;
  role: string;
  instructions: string;
  profile_id: string;
  model: string | null;
  cwd: string | null;
  permission_mode: PermissionMode;
  paused: number;
  created_at: string;
}
interface JobRow {
  id: string;
  agent_id: string;
  title: string;
  description: string;
  status: AgentJob['status'];
  feedback: string;
  task_id: string | null;
  session_id: string | null;
  result: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

interface AgentParams {
  name: string;
  role?: string;
  instructions?: string;
  profileId: string;
  model?: string;
  cwd?: string;
  permissionMode?: PermissionMode;
}

const MAX_RESULT = 20_000;
const toAgent = (r: AgentRow, jobs: JobRow[]): Agent => ({
  id: r.id,
  name: r.name,
  role: r.role,
  instructions: r.instructions,
  profileId: r.profile_id,
  ...(r.model ? { model: r.model } : {}),
  ...(r.cwd ? { cwd: r.cwd } : {}),
  permissionMode: r.permission_mode,
  paused: !!r.paused,
  createdAt: r.created_at,
  status: jobs.some((j) => j.status === 'running') ? 'working' : r.paused ? 'paused' : 'idle',
  open: jobs.filter((j) => j.status === 'todo' || j.status === 'running' || j.status === 'review').length,
});
const toJob = (r: JobRow): AgentJob => ({
  id: r.id,
  agentId: r.agent_id,
  title: r.title,
  description: r.description,
  status: r.status,
  createdAt: r.created_at,
  ...(r.feedback ? { feedback: r.feedback } : {}),
  ...(r.session_id ? { sessionId: r.session_id } : {}),
  ...(r.result ? { result: r.result } : {}),
  ...(r.started_at ? { startedAt: r.started_at } : {}),
  ...(r.ended_at ? { endedAt: r.ended_at } : {}),
});

/** What the agent is told: its own brief, then the job, then every round of reviewer feedback. */
export function buildPrompt(
  a: { name: string; role: string; instructions: string },
  j: { title: string; description: string; feedback: string },
): string {
  const parts = [`You are "${a.name}"${a.role ? `, working as ${a.role}` : ''}.`];
  if (a.instructions.trim()) parts.push(a.instructions.trim());
  parts.push(`Your job: ${j.title}`);
  if (j.description.trim()) parts.push(j.description.trim());
  if (j.feedback.trim()) parts.push(`The reviewer sent your earlier result back with this feedback:\n${j.feedback.trim()}`);
  parts.push(
    'Finish with a short report of what you did and what the result is. The reviewer reads that report to approve or send the job back.',
  );
  return parts.join('\n\n');
}

export const agentsModule: Module = {
  name: 'agents',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'agents_001',
        sql: `
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', instructions TEXT NOT NULL DEFAULT '', profile_id TEXT NOT NULL,
        model TEXT, cwd TEXT, permission_mode TEXT NOT NULL DEFAULT 'accept-edits', paused INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE agent_jobs (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo',
        feedback TEXT NOT NULL DEFAULT '', task_id TEXT, session_id TEXT, result TEXT, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT);
      CREATE INDEX agent_jobs_agent ON agent_jobs(agent_id, status);`,
      },
    ]);
    const tasks = () => app.service('tasks');
    const profiles = () => app.service('profiles');
    const now = () => new Date().toISOString();

    // a job whose task outlived the restart is followed again, the others are recorded as interrupted; the tasks module has sorted out its tasks by then
    const left = rows<JobRow>(app.db, "SELECT * FROM agent_jobs WHERE status = 'running'");
    app.onStart(async () => {
      await app.service('sessions').reattached;
      for (const job of left) {
        const task = job.task_id ? tasks().get(job.task_id) : null;
        if (task && (task.status === 'running' || task.status === 'queued')) follow(job.agent_id, job.id, task.id);
        else
          app.db
            .prepare("UPDATE agent_jobs SET status = 'error', ended_at = ?, result = 'interrupted by daemon restart' WHERE id = ?")
            .run(now(), job.id);
      }
      // only now are the dead jobs out of the way: before this a waiting job would find its agent still busy
      for (const r of rows<{ id: string }>(app.db, 'SELECT id FROM agents')) pumpSoon(r.id);
    });

    const agentRow = (id: string) => row<AgentRow>(app.db, 'SELECT * FROM agents WHERE id = ?', id);
    const mustAgent = (id: string): AgentRow => {
      const r = agentRow(id);
      if (!r) throw new ProtoErr('not_found', `unknown agent ${id}`);
      return r;
    };
    const jobRow = (id: string) => row<JobRow>(app.db, 'SELECT * FROM agent_jobs WHERE id = ?', id);
    const mustJob = (id: string): JobRow => {
      const r = jobRow(id);
      if (!r) throw new ProtoErr('not_found', `unknown job ${id}`);
      return r;
    };
    const jobsOf = (agentId: string) => rows<JobRow>(app.db, 'SELECT * FROM agent_jobs WHERE agent_id = ?', agentId);
    const agentInfo = (id: string): Agent => toAgent(mustAgent(id), jobsOf(id));
    const emitAgent = (id: string) => {
      if (agentRow(id)) app.emit('agent.updated', { agent: agentInfo(id) }, 'sessions');
    };
    const emitJob = (id: string) => {
      const r = jobRow(id);
      if (r) {
        app.emit('agent.job', { job: toJob(r) }, 'sessions');
        emitAgent(r.agent_id);
      }
    };

    let stopped = false;
    app.onStop(() => {
      stopped = true;
    });

    function follow(agentId: string, jobId: string, taskId: string): void {
      void tasks()
        .finished(taskId)
        .then((t) => {
          if (stopped) return;
          const text = lastAssistantText(app, t.sessionId) || t.summary || '';
          const failed = t.status === 'error';
          app.db
            .prepare('UPDATE agent_jobs SET status = ?, result = ?, ended_at = ? WHERE id = ?')
            .run(failed ? 'error' : 'review', text.slice(0, MAX_RESULT), now(), jobId);
          emitJob(jobId);
          pumpSoon(agentId);
        })
        .catch((e) => {
          // the daemon stops: the job stays 'running' for the next daemon, which follows its task again or records it as interrupted
          if (stopped) return;
          // the task is gone or its outcome could not be recorded: fail the job, or it would stay 'running' and block the agent for good
          app.log.error('agent job lost its task', { jobId, taskId, error: errText(e) });
          try {
            app.db
              .prepare("UPDATE agent_jobs SET status = 'error', result = ?, ended_at = ? WHERE id = ? AND status = 'running'")
              .run(errText(e).slice(0, MAX_RESULT), now(), jobId);
            emitJob(jobId);
            pumpSoon(agentId);
          } catch {
            /* database closed: shutting down */
          }
        });
    }

    const starting = new Set<string>();
    /** One job at a time per agent. */
    async function pump(agentId: string): Promise<void> {
      const a = agentRow(agentId);
      if (!a || a.paused || starting.has(agentId)) return;
      if (jobsOf(agentId).some((j) => j.status === 'running')) return;
      const next = row<JobRow>(
        app.db,
        "SELECT * FROM agent_jobs WHERE agent_id = ? AND status = 'todo' ORDER BY created_at, rowid LIMIT 1",
        agentId,
      );
      if (!next) return;
      starting.add(agentId);
      try {
        const task = await tasks().start({
          profileId: a.profile_id,
          model: a.model ?? undefined,
          cwd: a.cwd ?? undefined,
          permissionMode: a.permission_mode,
          prompt: buildPrompt(
            { name: a.name, role: a.role, instructions: a.instructions },
            { title: next.title, description: next.description, feedback: next.feedback },
          ),
          title: `${a.name}: ${next.title}`,
          agentId: a.id,
        });
        app.db
          .prepare("UPDATE agent_jobs SET status = 'running', task_id = ?, session_id = ?, started_at = ?, ended_at = NULL WHERE id = ?")
          .run(task.id, task.sessionId, now(), next.id);
        emitJob(next.id);
        follow(agentId, next.id, task.id);
      } catch (e) {
        // could not start (bad folder, profile gone): record it on the job so it is visible, not retried in a loop
        app.db
          .prepare("UPDATE agent_jobs SET status = 'error', result = ?, started_at = ?, ended_at = ? WHERE id = ?")
          .run(errText(e).slice(0, MAX_RESULT), now(), now(), next.id);
        emitJob(next.id);
        // not a direct call: `starting` still holds this agent until `finally`, so pump() would return at once and the queue would stall
        pumpSoon(agentId);
      } finally {
        starting.delete(agentId);
      }
    }
    const pumpSoon = (agentId: string) => {
      setImmediate(() => {
        pump(agentId).catch((e) => app.log.error('agent pump failed', { error: String(e) }));
      });
    };

    const id = S.str({ minLength: 1, maxLength: 64 });
    const nz = (v: string | undefined | null) => (v ? v : null);
    const fields = {
      name: S.str({ minLength: 1, maxLength: 100 }),
      role: S.optStr({ maxLength: 100 }),
      instructions: S.optStr({ maxLength: 20_000 }),
      profileId: S.str({ minLength: 1, maxLength: 64 }),
      model: S.optStr({ maxLength: 200 }),
      cwd: S.optStr({ maxLength: 1000 }),
      permissionMode: S.optStr({ enum: PERMISSION_MODES }),
    };

    app.op('agents.list', {
      scope: 'sessions',
      handler: () => rows<AgentRow>(app.db, 'SELECT * FROM agents ORDER BY created_at, rowid').map((r) => toAgent(r, jobsOf(r.id))),
    });
    app.op('agents.create', {
      scope: 'sessions',
      params: S.obj(fields),
      audit: (p: { name: string }) => `create agent "${p.name}"`,
      handler: async (p: AgentParams) => {
        profiles().get(p.profileId);
        await requireCode(profiles(), p.profileId, p.model);
        const aid = app.newId();
        app.db
          .prepare(
            'INSERT INTO agents (id, name, role, instructions, profile_id, model, cwd, permission_mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            aid,
            p.name.trim(),
            p.role ?? '',
            p.instructions ?? '',
            p.profileId,
            nz(p.model),
            nz(p.cwd),
            p.permissionMode ?? 'accept-edits',
            now(),
          );
        emitAgent(aid);
        return agentInfo(aid);
      },
    });
    app.op('agents.update', {
      scope: 'sessions',
      params: S.obj({ id, ...S.partial(fields), paused: S.optBool() }),
      audit: (p: { id: string; paused?: boolean }) =>
        p.paused === undefined ? `update agent ${p.id}` : `${p.paused ? 'pause' : 'resume'} agent ${p.id}`,
      handler: async (p: { id: string; paused?: boolean } & Partial<AgentParams>) => {
        const cur = mustAgent(p.id);
        if (p.profileId !== undefined) profiles().get(p.profileId);
        if (p.profileId !== undefined || 'model' in p)
          await requireCode(profiles(), p.profileId ?? cur.profile_id, 'model' in p ? p.model : cur.model);
        app.db
          .prepare('UPDATE agents SET name=?, role=?, instructions=?, profile_id=?, model=?, cwd=?, permission_mode=?, paused=? WHERE id=?')
          .run(
            (p.name ?? cur.name).trim(),
            p.role ?? cur.role,
            p.instructions ?? cur.instructions,
            p.profileId ?? cur.profile_id,
            'model' in p ? nz(p.model) : cur.model,
            'cwd' in p ? nz(p.cwd) : cur.cwd,
            p.permissionMode ?? cur.permission_mode,
            p.paused === undefined ? cur.paused : p.paused ? 1 : 0,
            p.id,
          );
        emitAgent(p.id);
        if (p.paused === false) pumpSoon(p.id);
        return agentInfo(p.id);
      },
    });
    app.op('agents.delete', {
      scope: 'sessions',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `delete agent ${p.id}`,
      handler: ({ id }: { id: string }) => {
        mustAgent(id);
        if (app.db.prepare("SELECT 1 FROM agent_jobs WHERE agent_id = ? AND status = 'running'").get(id))
          throw new ProtoErr('bad_request', 'agent has a running job');
        app.db.prepare('DELETE FROM agent_jobs WHERE agent_id = ?').run(id);
        app.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
        app.emit('agent.deleted', { id }, 'sessions');
        return {};
      },
    });

    app.op('agents.jobs', {
      scope: 'sessions',
      params: S.obj({ agentId: S.optStr({ maxLength: 64 }) }),
      handler: (p: { agentId?: string }) => {
        const jobs = p.agentId
          ? rows<JobRow>(app.db, 'SELECT * FROM agent_jobs WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200', p.agentId)
          : rows<JobRow>(app.db, 'SELECT * FROM agent_jobs ORDER BY created_at DESC, rowid DESC LIMIT 200');
        return jobs.map(toJob);
      },
    });
    app.op('agents.jobCreate', {
      scope: 'sessions',
      params: S.obj({ agentId: id, title: S.str({ minLength: 1, maxLength: 300 }), description: S.optStr({ maxLength: 20_000 }) }),
      audit: (p: { agentId: string; title: string }) => `give agent ${p.agentId} a job: ${p.title.slice(0, 60)}`,
      handler: (p: { agentId: string; title: string; description?: string }) => {
        mustAgent(p.agentId);
        const jid = app.newId();
        app.db
          .prepare("INSERT INTO agent_jobs (id, agent_id, title, description, status, created_at) VALUES (?, ?, ?, ?, 'todo', ?)")
          .run(jid, p.agentId, p.title.trim(), p.description ?? '', now());
        emitJob(jid);
        pumpSoon(p.agentId);
        return toJob(mustJob(jid));
      },
    });
    app.op('agents.jobDecide', {
      scope: 'sessions',
      params: S.obj({ id, decision: S.str({ enum: ['approve', 'revise'] as const }), note: S.optStr({ maxLength: 20_000 }) }),
      audit: (p: { id: string; decision: string }) => `${p.decision} agent job ${p.id}`,
      handler: (p: { id: string; decision: 'approve' | 'revise'; note?: string }) => {
        const j = mustJob(p.id);
        if (j.status !== 'review') throw new ProtoErr('bad_request', 'job is not waiting for review');
        if (p.decision === 'approve') app.db.prepare("UPDATE agent_jobs SET status = 'done' WHERE id = ?").run(j.id);
        else {
          const note = (p.note ?? '').trim();
          if (!note) throw new ProtoErr('bad_request', 'feedback is required to send a job back');
          app.db
            .prepare("UPDATE agent_jobs SET status = 'todo', feedback = ? WHERE id = ?")
            .run(j.feedback ? `${j.feedback}\n\n${note}` : note, j.id);
        }
        emitJob(j.id);
        if (p.decision === 'revise') pumpSoon(j.agent_id);
        return toJob(mustJob(j.id));
      },
    });
    app.op('agents.jobRetry', {
      scope: 'sessions',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `retry agent job ${p.id}`,
      handler: ({ id }: { id: string }) => {
        const j = mustJob(id);
        if (j.status !== 'error') throw new ProtoErr('bad_request', 'only a failed job can be retried');
        app.db.prepare("UPDATE agent_jobs SET status = 'todo', result = NULL WHERE id = ?").run(id);
        emitJob(id);
        pumpSoon(j.agent_id);
        return toJob(mustJob(id));
      },
    });
    app.op('agents.jobDelete', {
      scope: 'sessions',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `delete agent job ${p.id}`,
      handler: ({ id }: { id: string }) => {
        const j = mustJob(id);
        if (j.status === 'running') throw new ProtoErr('bad_request', 'job is running');
        app.db.prepare('DELETE FROM agent_jobs WHERE id = ?').run(id);
        app.emit('agent.jobDeleted', { id, agentId: j.agent_id }, 'sessions');
        emitAgent(j.agent_id);
        return {};
      },
    });
  },
};
