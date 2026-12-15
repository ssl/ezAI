// Taking the conversation back to an earlier user message: the history in ezAI and, for Claude Code, its transcript.
import type { ImageData, SessionMessage, UndoResult } from '../../../../protocol/index.ts';
import { S } from '../../../../protocol/schema.ts';
import { ProtoErr } from '../../core/app.ts';
import { planFork } from '../../sessions/claude-fork.ts';
import type { PendingFork } from '../../sessions/store.ts';
import { emitUpdated, mustGet, type SessionsCtx, sessionInfo } from './context.ts';
import { ownsTranscript } from './lifecycle.ts';
import { type IdP, idProps, refId } from './op-params.ts';

const busy = (reason: string, message: string) => new ProtoErr('conflict', message, { reason });

/** The user message `mid` names: itself, or for another message the user message of its turn; without `mid` the last one. */
function targetOf(ctx: SessionsCtx, id: string, mid: string | undefined): SessionMessage {
  const all = ctx.store.messages(id);
  const end = mid === undefined ? all.length - 1 : all.findIndex((m) => m.id === mid);
  if (mid !== undefined && end < 0) throw new ProtoErr('not_found', 'unknown message');
  const user = all.slice(0, end + 1).findLast((m) => m.role === 'user');
  if (!user) throw new ProtoErr('not_found', 'no message of yours to take back', { reason: 'no_user_message' });
  return user;
}

/** What an earlier undo took out goes back in the order it was written: before what came after the message it kept. */
function inOrder(dropped: SessionMessage[], earlier: PendingFork | null): SessionMessage[] {
  if (!earlier) return dropped;
  const k = earlier.kept === null ? -1 : dropped.findIndex((m) => m.id === earlier.kept);
  return [...dropped.slice(0, k + 1), ...earlier.undone, ...dropped.slice(k + 1)];
}

export function undoTo(ctx: SessionsCtx, id: string, mid?: string): UndoResult {
  const { store, lives, tasks, procs, profiles } = ctx;
  const cur = mustGet(ctx, id);
  if (lives.has(id)) throw busy('running', 'session is running; interrupt it first');
  if ([...(tasks.get(id)?.values() ?? [])].some((t) => t.status === 'running' || t.status === 'pending'))
    throw busy('tasks_running', 'background tasks are still running; stop them first');
  const target = targetOf(ctx, id, mid);
  const all = store.messages(id);
  const at = all.findIndex((m) => m.id === target.id);
  const dropped = all.slice(at);
  const kept = all[at - 1]?.id ?? null;
  const earlier = store.fork(id);

  // undefined: the engine keeps no conversation of its own, or none yet
  let fork: PendingFork | null | undefined;
  if (cur.sdkSessionId) {
    if (!ownsTranscript(ctx, cur))
      throw new ProtoErr('bad_request', 'this engine cannot take its conversation back', { reason: 'unsupported' });
    const undone = inOrder(dropped, earlier);
    const known = new Set(undone.filter((m) => m.role === 'user').map((m) => m.id));
    const plan = planFork(profiles.configDirFor(cur.profileId), cur.sdkSessionId, target.id, known);
    fork = plan.at ? { at: plan.at, dropsTurn: plan.dropsTurn, kept, undone } : null;
  }

  // the model the session had at that message, unless it was changed by hand since Claude Code switched
  const switches = dropped.flatMap((m) => (m.switch ? [m.switch] : []));
  const before = switches[0]?.from;
  const model = before && switches.at(-1)?.to === cur.model ? before : undefined;

  // a running process has the whole conversation in memory
  procs.get(id)?.close();
  ctx.atomic(() => {
    store.deleteFrom(id, target.id);
    if (fork !== undefined) store.setFork(id, fork);
    // a fork at nothing: the message began Claude Code's conversation, so the next turn starts a new one
    store.patch(id, { context: null, ...(model ? { model } : {}), ...(fork === null ? { sdkSessionId: null } : {}) });
    ctx.emit('session.history', { sid: id, from: target.id }, 'sessions');
    emitUpdated(ctx, id);
  });
  const images: ImageData[] = [];
  let text = '';
  for (const p of target.parts) {
    if (p.type === 'image') images.push({ mediaType: p.mediaType, data: p.data });
    else if (p.type === 'text') text += p.text;
  }
  return { session: sessionInfo(ctx, mustGet(ctx, id)), text, images };
}

export function registerUndoOp(ctx: SessionsCtx): void {
  ctx.app.op('sessions.undoTo', {
    scope: 'sessions',
    params: S.obj({ ...idProps, messageId: S.optStr({ minLength: 1, maxLength: 200 }) }),
    audit: (p: IdP) => `undo messages of session ${refId(p)}`,
    handler: (p: IdP & { messageId?: string }) => undoTo(ctx, refId(p), p.messageId),
  });
}
