import type { UpdatePhase, UpdateStatus } from '../../../protocol/index.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { ezaiHome } from '../core/config.ts';
import { errText } from '../lib/errors.ts';
import { applyUpdate, checkUpdate, needsRestart, type UpdateCheck, UpdateError } from '../lib/updater.ts';
import { readUpdateState, writeUpdateState } from '../supervisor.ts';

const FIRST_CHECK_MS = 30_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
/** The timer starts before `update.applied` is sent and `update.apply` is answered: this is the time both get to reach the clients. */
const RESTART_DELAY_MS = 200;

export interface UpdateService {
  /** Why no session may start a turn or a host right now, or null: during an update the files on disk change under the daemon. */
  blocked(): string | null;
}

/** The git work is in lib/updater.ts; this keeps the last answer, tells the clients and hands a restart to the supervisor through `update-state.json`. */
export const updateModule: Module = {
  name: 'update',
  init(app: App) {
    const { run, root, restart, entry } = app.update;
    const home = ezaiHome();
    let check: UpdateCheck = { state: app.rev === null ? 'not_git' : 'ok', rev: app.rev, behind: 0, commits: [] };
    let checkedAt: string | null = null;
    let checking: Promise<void> | null = null;
    let applying = false;
    /** An update is in the checkout but this daemon still runs the old code, and no supervisor restarts it. */
    let staleDaemon = false;
    /** An update failed and could not be undone: what is on disk is neither the old version nor a checked new one. */
    let halfUpdated = false;
    /** Set while the daemon waits to be restarted by its supervisor. */
    let restartTimer: NodeJS.Timeout | undefined;

    app.services.update = {
      blocked() {
        if (applying || restartTimer) return 'update in progress: ezAI is updating itself, try again in a moment';
        if (halfUpdated) return 'restart needed: an update failed and could not be undone, see the update status and restart ezAI';
        if (staleDaemon) return 'restart needed: ezAI was updated, restart it to start new work';
        return null;
      },
    };

    const status = (): UpdateStatus => {
      // read each time: the supervisor settles the file after this daemon has started
      const file = readUpdateState(home);
      return {
        ...check,
        checkedAt,
        supervised: restart !== undefined,
        manualRestart: staleDaemon || file?.manualRestart === true,
        applying,
        ...(file?.result
          ? { last: { at: file.at, from: file.from, to: file.to, result: file.result, ...(file.error ? { error: file.error } : {}) } }
          : {}),
      };
    };
    const took = (next: UpdateCheck) => {
      check = next;
      checkedAt = new Date().toISOString();
    };
    /** A failed fetch or merge is the caller's to see, in git's words; nothing was changed. */
    const asProtoErr = (e: unknown) => (e instanceof UpdateError ? new ProtoErr('unavailable', e.message) : e);

    /** One fetch at a time: callers that arrive during one get its answer. */
    const refresh = (): Promise<void> => {
      checking ??= checkUpdate(run, root)
        .then(took)
        .finally(() => {
          checking = null;
        });
      return checking;
    };

    app.op('update.status', { scope: 'sessions', handler: status });
    app.op('update.check', {
      scope: 'sessions',
      handler: async () => {
        // an apply fetches itself, and git must not run twice in one checkout
        try {
          if (!applying) await refresh();
        } catch (e) {
          throw asProtoErr(e);
        }
        return status();
      },
    });
    app.op('update.apply', {
      // replaces the code the daemon runs (git merge, npm ci)
      scope: 'admin',
      audit: true,
      handler: async () => {
        if (applying) throw new ProtoErr('conflict', 'an update is already being applied');
        applying = true;
        try {
          await apply();
        } catch (e) {
          throw asProtoErr(e);
        } finally {
          applying = false;
        }
        return status();
      },
    });

    async function apply(): Promise<void> {
      await checking?.catch(() => {});
      const progress = (phase: UpdatePhase, message?: string) => app.emit('update.progress', { phase, ...(message ? { message } : {}) });
      const outcome = await applyUpdate(run, root, progress, entry);
      const at = new Date().toISOString();
      if (outcome.kind === 'unchanged') {
        took(outcome.check);
        return;
      }
      const { from, to } = outcome;
      if (outcome.kind === 'failed') {
        app.log.warn(`update to ${to.slice(0, 12)} failed`, { result: outcome.result, error: outcome.error });
        writeUpdateState(home, {
          from,
          to,
          lockChanged: outcome.redo.install,
          ...(outcome.redo.build ? { rebuild: true } : {}),
          pending: false,
          at,
          result: outcome.result,
          error: outcome.error,
        });
        // after a rollback that did not work the checkout is on `to`: ask again rather than guess
        if (outcome.result === 'rollback_failed') {
          halfUpdated = true;
          await refresh().catch(() => {});
        } else took(outcome.check);
        return;
      }

      const { changed, redo } = outcome;
      took({ state: 'ok', rev: to, behind: 0, commits: [] });
      const restarting = needsRestart(changed) && restart !== undefined;
      writeUpdateState(home, {
        from,
        to,
        lockChanged: redo.install,
        ...(redo.build ? { rebuild: true } : {}),
        at,
        // pending: the supervisor checks the new daemon and settles the result
        ...(restarting ? { pending: true } : { pending: false, result: 'updated' }),
      });
      if (restarting) {
        app.emit('update.progress', { phase: 'restart' });
        restartTimer = setTimeout(() => restart({ supervisor: changed.supervisor }), RESTART_DELAY_MS);
      } else {
        // the web files on disk are the new ones from here on
        app.rev = to;
        staleDaemon = needsRestart(changed);
      }
      app.log.info(`updated ${from.slice(0, 12)} → ${to.slice(0, 12)}${restarting ? ', restarting' : ''}`);
      app.emit('update.applied', { rev: to, web: changed.web, desktop: changed.desktop, daemon: restarting });
    }

    if (app.update.autoCheck) {
      /** What a client shows of a check: it is told only when one of these moved. */
      const shown = () => `${check.state} ${check.rev} ${check.behind}`;
      const quiet = () => {
        if (applying) return;
        const before = shown();
        refresh()
          .then(() => {
            if (shown() !== before) app.emit('update.status', status());
          })
          .catch((e) => app.log.warn('update check failed', { error: errText(e) }));
      };
      const first = setTimeout(quiet, app.update.autoCheck === true ? FIRST_CHECK_MS : app.update.autoCheck.firstMs);
      const every = setInterval(quiet, CHECK_EVERY_MS);
      first.unref();
      every.unref();
      app.onStop(() => {
        clearTimeout(first);
        clearInterval(every);
      });
    }
    app.onStop(() => clearTimeout(restartTimer));
  },
};
