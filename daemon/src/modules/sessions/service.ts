// app.services.sessions: what other modules use to start and follow sessions.
import { placeOf } from '../../sessions/store.ts';
import { decideApproval, pageAllowed } from './approvals.ts';
import { emitUpdated, messagePage, mustGet, type SessionsCtx, sessionInfo } from './context.ts';
import { createSession, sendMessage } from './lifecycle.ts';
import { runOneOff } from './one-off.ts';
import type { SessionsService } from './types.ts';

export function createSessionsService(ctx: SessionsCtx, reattached: Promise<void>): SessionsService {
  const { store, lives, tasks, procs, goals } = ctx;
  return {
    create: (p) => createSession(ctx, p),
    send: (id, prompt, images) => sendMessage(ctx, id, prompt, images),
    runningOn: (profileId) => [...lives.keys()].some((sid) => store.get(sid)?.profileId === profileId),
    get: (id, window = {}) => ({
      session: sessionInfo(ctx, mustGet(ctx, id)),
      ...messagePage(ctx, id, window),
      pendingApprovals: [...(lives.get(id)?.requests.values() ?? [])],
      tasks: [...(tasks.get(id)?.values() ?? [])],
      process: procs.has(id),
      goal: goals.get(id) ?? null,
    }),
    has: (id) => store.get(id) !== null,
    info: (id) => {
      const r = store.get(id);
      return r ? sessionInfo(ctx, r) : null;
    },
    pageAllowed: (id, origin) => pageAllowed(ctx, id, origin),
    computer: (id) => store.get(id)?.computer === true,
    bypass: (id) => store.get(id)?.permissionMode === 'bypass',
    list: () => store.list().map((r) => sessionInfo(ctx, r)),
    activity: (id) => ({ approvals: [...(lives.get(id)?.requests.values() ?? [])], tasks: [...(tasks.get(id)?.values() ?? [])] }),
    move: (ids, from, to) => {
      for (const id of ids) {
        const r = store.get(id);
        if (!r || placeOf(r) !== from) continue;
        store.setPlace(id, to);
        emitUpdated(ctx, id);
      }
    },
    interrupt: (id) => {
      mustGet(ctx, id);
      lives.get(id)?.ctl.abort();
    },
    decide: (id, aid, allow) => {
      mustGet(ctx, id);
      decideApproval(ctx, id, aid, { allow });
    },
    oneOff: (o) => runOneOff(ctx, o),
    closeOneOff: (o) => {
      try {
        ctx.localRuntimeFor(o.kind, o.profileId).close?.(o.sid);
      } catch {
        /* the account is gone, and its process with it */
      }
    },
    async wait(id) {
      // a turn that was cut off is followed by the one that continues it
      for (let live = lives.get(id); live; live = lives.get(id)) await live.done;
      return sessionInfo(ctx, mustGet(ctx, id));
    },
    reattached,
  };
}
