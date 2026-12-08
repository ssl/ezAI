// Decisions the update panel and the page take from the daemon's answers; no DOM here.

/**
 * A desktop app whose own code changed relaunches; a browser can only reload the web files.
 * @param {{ web: boolean, desktop: boolean }} changed
 * @param {boolean} canRelaunch
 * @returns {'relaunch' | 'reload' | 'none'}
 */
export function afterUpdate(changed, canRelaunch) {
  if (changed.desktop && canRelaunch) return 'relaunch';
  return changed.web ? 'reload' : 'none';
}

/**
 * The status line as a translation key with its variables.
 * @param {UpdateStatus} status
 * @param {UpdatePhase | null} phase null when no update runs
 * @returns {{ key: string, vars?: Record<string, string | number> }}
 */
export function statusLine(status, phase) {
  if (phase) return { key: `update.phase.${phase}` };
  if (status.applying) return { key: 'update.busy' };
  if (status.manualRestart) return { key: 'update.manualRestart' };
  if (status.state !== 'ok') return { key: `update.state.${status.state}` };
  if (status.behind > 0) return { key: status.behind === 1 ? 'update.behindOne' : 'update.behind', vars: { count: status.behind } };
  return { key: status.checkedAt ? 'update.upToDate' : 'update.unchecked' };
}

/**
 * Whether the Update button is offered.
 * @param {UpdateStatus} status
 */
export const canApply = (status) => status.state === 'ok' && status.behind > 0 && !status.applying && !status.manualRestart;
