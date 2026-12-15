// What a long-lived Claude Code process reports outside a single turn.
import type { AgentTask, SessionMessage } from '../../../../protocol/index.ts';
import { catalogLabel } from '../../lib/claude-models.ts';
import type { SessionHost } from '../../sessions/runtime.ts';
import { getSettings } from '../core-modules.ts';
import { emitUpdated, nowIso, type SessionsCtx } from './context.ts';
import { text } from './texts.ts';
import { beginTurn } from './turns.ts';

const MAX_TASKS_KEPT = 50;

/** 'claude-opus-4-8' -> 'Opus 4.8'; aliases and other ids stay as they are. */
const modelName = (m: string) => (/^claude-[a-z]+-\d/.test(m) ? catalogLabel(m.replace(/\[.*\]$/, '')) : m);

export function hostFor(ctx: SessionsCtx, id: string): SessionHost {
  const { app, store, lives, tasks, goals, procs } = ctx;
  return {
    task: (t) => {
      if (ctx.stopping || !store.get(id)) return;
      const m = tasks.get(id) ?? new Map<string, AgentTask>();
      m.set(t.id, t);
      if (m.size > MAX_TASKS_KEPT) for (const k of [...m.keys()].slice(0, m.size - MAX_TASKS_KEPT)) m.delete(k);
      tasks.set(id, m);
      ctx.emit('session.task', { sid: id, task: t }, 'sessions');
    },
    part: (part) => {
      if (ctx.stopping || !store.get(id)) return;
      // the turn is over, so the part goes to the message that holds the parent tool_use
      const msg =
        [...store.messages(id)].reverse().find((m) => m.parts.some((x) => x.type === 'tool_use' && x.toolUseId === part.parentToolUseId)) ??
        [...store.messages(id)].reverse().find((m) => m.role === 'assistant');
      if (msg) store.appendParts(msg.id, [part]);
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
    process: (ctl) => {
      if (ctl) procs.set(id, ctl);
      else {
        procs.delete(id);
        if (goals.delete(id) && !ctx.stopping && store.get(id)) ctx.emit('session.goal', { sid: id, goal: null }, 'sessions');
      }
      if (!ctx.stopping && store.get(id)) ctx.emit('session.process', { sid: id, alive: !!ctl }, 'sessions');
    },
  };
}
