// Wires the pieces in ./sessions/ together; ../sessions/ holds the engine runtimes and the store.
import type { App, Module } from '../core/app.ts';
import { errText } from '../lib/errors.ts';
import { registerClaudeCodeOps } from './sessions/claude-code-ops.ts';
import { createSessionsContext, emitUpdated } from './sessions/context.ts';
import { wireSessionHosts } from './sessions/hosts.ts';
import { registerSessionOps } from './sessions/ops.ts';
import { createSessionsService } from './sessions/service.ts';
import { registerSessionTools } from './sessions/session-tools.ts';
import { registerUndoOp } from './sessions/undo.ts';

export { titleFrom } from './sessions/lifecycle.ts';
export type { CreateParams, SessionsService } from './sessions/types.ts';

export const sessionsModule: Module = {
  name: 'sessions',
  init(app: App) {
    const ctx = createSessionsContext(app);
    const pickUp = wireSessionHosts(ctx);
    app.onStop((mode) => ctx.shutdown(mode));

    // a session that says it is running was at work when the previous daemon stopped; picking it up needs the other modules, so it waits for the start hooks
    let ready: () => void = () => {};
    const reattached = new Promise<void>((resolve) => {
      ready = resolve;
    });
    app.onStart(async () => {
      try {
        await pickUp();
      } catch (e) {
        app.log.error('could not pick up the sessions that were running', { error: errText(e) });
      }
      ready();
    });

    const service = createSessionsService(ctx, reattached);
    app.services.sessions = service;
    registerSessionOps(ctx, service);
    registerClaudeCodeOps(ctx);
    registerUndoOp(ctx);
    registerSessionTools(ctx);

    // a changed or removed account: drop idle processes that still hold the old token
    app.bus.on('profile.credentials', (profileId: string) => {
      for (const [sid, ctl] of [...ctx.procs]) if (!ctx.lives.has(sid) && ctx.store.get(sid)?.profileId === profileId) ctl.close();
    });
    // Codex cannot read Claude Code's conversation, nor the other way round: the next turn carries the history as text
    app.bus.on('profile.engine', (profileId: string) => {
      for (const sid of ctx.store.forgetEngine(profileId)) emitUpdated(ctx, sid);
    });
  },
};
