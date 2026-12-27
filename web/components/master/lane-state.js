// How a session is doing, as Master shows it: the lanes and the scenes share this.
import { h, icon, t } from '../../core/ui.js';

/** The time the lanes show, ending now. */
export const WINDOW_MS = 15 * 60_000;

/** @typedef {'wait' | 'error' | 'run' | 'limit' | 'done' | 'idle'} LaneState */
/** @type {LaneState[]} what needs you comes first */
const ORDER = ['wait', 'error', 'run', 'limit', 'done', 'idle'];
/** @type {Partial<Record<LaneState, IconName>>} */
const MARK = { wait: 'pauseCircle', done: 'check', error: 'alert', limit: 'minusCircle', idle: 'moon' };

/** Its subagents and background tasks that are at work. @param {MasterSession} s */
const busyWorkers = (s) => s.workers.filter((w) => w.status === 'running' || w.status === 'pending');

/** The session itself is in a turn; its workers may go on after it. @param {MasterSession} s */
export const inTurn = (s) => s.status === 'running' || s.status === 'waiting_approval';

/**
 * @param {MasterSession} s
 * @param {number} now
 * @returns {LaneState}
 */
export function laneState(s, now = Date.now()) {
  if (s.status === 'waiting_approval') return 'wait';
  if (s.status === 'error') return 'error';
  if (s.status === 'limit_reached') return 'limit';
  if (s.status === 'running' || busyWorkers(s).length) return 'run';
  return s.turnEndedAt && now - Date.parse(s.turnEndedAt) < WINDOW_MS ? 'done' : 'idle';
}

/** The state in words; between turns it says how many workers go on. @param {MasterSession} s @param {LaneState} state */
export function stateText(s, state) {
  const n = busyWorkers(s).length;
  if (state !== 'run' || inTurn(s)) return t(`master.status.${state}`);
  return n === 1 ? t('master.worker') : t('master.workers', { n });
}

/** What it does now: the tool of its turn, or what a worker is for. @param {MasterSession} s @returns {{ tool: string, detail: string } | null} */
export function doing(s) {
  if (inTurn(s)) return s.action;
  const w = busyWorkers(s).at(-1);
  return w ? { tool: w.lastTool || w.subagentType || '', detail: w.description } : null;
}

/**
 * The lanes in the order they are shown.
 * @param {MasterSession[]} sessions
 * @param {number} [now]
 */
export function laneOrder(sessions, now = Date.now()) {
  return [...sessions].sort(
    (a, b) => ORDER.indexOf(laneState(a, now)) - ORDER.indexOf(laneState(b, now)) || b.updatedAt.localeCompare(a.updatedAt),
  );
}

/** 'mcp__browser__navigate' reads as 'browser navigate'. @param {string} tool */
export const toolName = (tool) => tool.replace(/^mcp__/, '').replace(/__/g, ' ');

/** @param {LaneState | AgentTaskStatus} state */
export const mark = (state) => {
  if (state === 'run' || state === 'running') return h('span', { class: 'ez-spin' });
  const name =
    state === 'completed' ? 'check' : state === 'failed' ? 'alert' : state === 'stopped' ? 'stop' : MARK[/** @type {LaneState} */ (state)];
  return name ? icon(name) : null;
};
