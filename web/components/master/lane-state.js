// How a session is doing, as Master shows it: the lanes and the scenes share this.
import { h, icon } from '../../core/ui.js';

/** The time the lanes show, ending now. */
export const WINDOW_MS = 15 * 60_000;

/** @typedef {'wait' | 'error' | 'run' | 'limit' | 'done' | 'idle'} LaneState */
/** @type {LaneState[]} what needs you comes first */
const ORDER = ['wait', 'error', 'run', 'limit', 'done', 'idle'];
/** @type {Partial<Record<LaneState, IconName>>} */
const MARK = { wait: 'pauseCircle', done: 'check', error: 'alert', limit: 'minusCircle', idle: 'moon' };

/**
 * @param {MasterSession} s
 * @param {number} now
 * @returns {LaneState}
 */
export function laneState(s, now = Date.now()) {
  if (s.status === 'waiting_approval') return 'wait';
  if (s.status === 'error') return 'error';
  if (s.status === 'limit_reached') return 'limit';
  if (s.status === 'running') return 'run';
  return s.turnEndedAt && now - Date.parse(s.turnEndedAt) < WINDOW_MS ? 'done' : 'idle';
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
