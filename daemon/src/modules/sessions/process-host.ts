// What a long-lived Claude Code process reports outside a single turn.
import type { AgentTask, SessionMessage } from '../../../../protocol/index.ts';
import { catalogLabel } from '../../lib/claude-models.ts';
import type { SessionHost } from '../../sessions/runtime.ts';
import { getSettings } from '../core-modules.ts';
import { emitUpdated, nowIso, type SessionsCtx, workersOf } from './context.ts';
import { text } from './texts.ts';
import { beginTurn } from './turns.ts';

const MAX_TASKS_KEPT = 50;

/** 'claude-opus-4-8' -> 'Opus 4.8'; aliases and other ids stay as they are. */
const modelName = (m: string) => (/^claude-[a-z]+-\d/.test(m) ? catalogLabel(m.replace(/\[.*\]$/, '')) : m);

export function hostFor(ctx: SessionsCtx, id: string): SessionHost {
  const { app, store, lives, tasks, goals, procs } = ctx;
  const task = (t: AgentTask) => {
    if (ctx.stopping || !store.get(id)) return;
    const before = workersOf(ctx, id);
    const m = tasks.get(id) ?? new Map<string, AgentTask>();
    m.set(t.id, t);
    if (m.size > MAX_TASKS_KEPT) for (const k of [...m.keys()].slice(0, m.size - MAX_TASKS_KEPT)) m.delete(k);
    tasks.set(id, m);
    ctx.emit('session.task', { sid: id, task: t }, 'sessions');
    // the lists of sessions show who has workers, and follow no tasks
    if (workersOf(ctx, id) !== before) emitUpdated(ctx, id);
  };
  return {
    task,
    part: (part) => {
      if (ctx.stopping || !store.get(id)) return;
      // the turn is over, so the part goes to the message that holds the parent tool_use
      const mid = (part.parentToolUseId ? store.messageOfTool(id, part.parentToolUseId) : null) ?? store.lastAssistant(id);
      if (mid) store.appendParts(mid, [part]);
      ctx.emit('session.tool', { sid: id, part }, 'sessions');
    },
    autoTurn: () => {
      if (ctx.stopping || lives.has(id) || !store.get(id)) return null;
      const b = beginTurn(ctx, id);
      return { sink: b.sink, signal: b.live.ctl.signal, end: (err?: unknown) => b.finish(err) };
    },
    goal: (g) => {
      if (ctx.stopping || !store.get(id)) return;
      if (g) goals.set(id, g);
      else goals.delete(id);
      ctx.emit('session.goal', { sid: id, goal: g }, 'sessions');
    },
    modelSwitched: ({ from, to, category }) => {
      if (ctx.stopping || !store.get(id)) return;
      store.patch(id, { model: to });
      const why = `${text(getSettings(app).language, 'switchedAfterRefusal')}${category ? ` (${category})` : ''}`;
      const note: SessionMessage = {
        id: app.newId(),
        role: 'system',
        parts: [{ type: 'text', text: `⚠ ${modelName(from)} → ${modelName(to)}: ${why}` }],
        createdAt: nowIso(),
        switch: { from, to },
      };
      store.addMessage(id, note);
      ctx.emit('session.message', { sid: id, message: note }, 'sessions');
      ctx.emit('session.model', { sid: id, from, to, reason: 'refusal', category: category ?? null, messageId: note.id }, 'sessions');
      emitUpdated(ctx, id);
    },
    note: (line) => app.log.info(line, { session: id }),
    process: (ctl) => {
      if (ctl) procs.set(id, ctl);
      else {
        procs.delete(id);
        // its workers went with it, whether or not it could still say so
        for (const t of [...(tasks.get(id)?.values() ?? [])])
          if (!t.endedAt && t.status !== 'completed') task({ ...t, status: 'stopped', endedAt: nowIso() });
        if (goals.delete(id) && !ctx.stopping && store.get(id)) ctx.emit('session.goal', { sid: id, goal: null }, 'sessions');
      }
      if (!ctx.stopping && store.get(id)) ctx.emit('session.process', { sid: id, alive: !!ctl }, 'sessions');
    },
  };
}
