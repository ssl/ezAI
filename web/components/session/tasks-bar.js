// The bar above the composer with the subagents and background tasks of a session.

import { elapsed } from '../../core/format.js';
import { keepFocus } from '../../core/refocus.js';
import { h, icon, t } from '../../core/ui.js';

const ACTIVE = new Set(['running', 'pending', 'paused']);
/** @type {Record<AgentTaskStatus, string | null>} */
const TONE = { running: 'accent', pending: 'accent', paused: 'warning', completed: 'success', failed: 'danger', stopped: null };

/** @param {number} [ms] */
function duration(ms) {
  return ms ? elapsed(Math.round(ms / 1000)) : '';
}

/**
 * @typedef {object} TasksBarOptions
 * @property {(taskId: string) => Promise<unknown>} stop
 * @property {(e: unknown) => void} onError
 */

/** @param {TasksBarOptions} options */
export function createTasksBar({ stop, onError }) {
  const el = h('div', { 'data-part': 'tasks-bar', hidden: true });
  /** @type {Map<string, AgentTask>} */
  const tasks = new Map();
  let alive = false;
  let open = false;

  /**
   * @param {string} taskId
   * @param {HTMLButtonElement} btn
   */
  async function stopTask(taskId, btn) {
    btn.disabled = true;
    try {
      await stop(taskId);
    } catch (e) {
      btn.disabled = false;
      onError(e);
    }
  }

  /** @param {AgentTask} task */
  function row(task) {
    const active = ACTIVE.has(task.status);
    const meta = [
      task.subagentType,
      task.lastTool && active ? t('session.tasks.lastTool', { tool: task.lastTool }) : null,
      task.toolUses ? t('session.tasks.tools', { n: task.toolUses }) : null,
      duration(task.durationMs),
    ]
      .filter(Boolean)
      .join(', ');
    return h(
      'div',
      { 'data-part': 'task-row', 'data-status': task.status, 'data-task': task.id },
      h('span', { class: 'ez-badge', 'data-tone': TONE[task.status] ?? null }, t(`session.tasks.status.${task.status}`)),
      h(
        'div',
        { 'data-part': 'task-main' },
        h('span', { 'data-part': 'task-desc' }, task.description || task.type),
        meta ? h('span', { class: 'ez-faint', 'data-part': 'task-meta' }, meta) : null,
        task.summary && !active ? h('span', { class: 'ez-muted', 'data-part': 'task-summary' }, task.summary) : null,
      ),
      h('span', { class: 'ez-faint ez-mono', 'data-part': 'task-type' }, task.background ? t('session.tasks.background') : task.type),
      active && alive
        ? h(
            'button',
            {
              type: 'button',
              class: 'ez-btn',
              'data-variant': 'ghost',
              'data-part': 'task-stop',
              'aria-label': `${t('session.tasks.stop')}: ${task.description || task.type}`,
              onclick: (e) => stopTask(task.id, e.currentTarget),
            },
            icon('stop'),
            t('session.tasks.stop'),
          )
        : null,
    );
  }

  const activeCount = () => [...tasks.values()].filter((x) => ACTIVE.has(x.status)).length;

  // a task event or the toggle redraws the bar
  const render = () => keepFocus(el, 'data-task', draw);
  function draw() {
    const list = [...tasks.values()].sort(
      (a, b) => Number(ACTIVE.has(b.status)) - Number(ACTIVE.has(a.status)) || String(b.startedAt).localeCompare(String(a.startedAt)),
    );
    el.hidden = !list.length;
    if (!list.length) {
      el.replaceChildren();
      return;
    }
    const active = activeCount();
    const toggle = h(
      'button',
      {
        type: 'button',
        class: 'ez-btn',
        'data-variant': 'ghost',
        'data-part': 'tasks-toggle',
        'aria-expanded': String(open),
        onclick: () => {
          open = !open;
          render();
        },
      },
      icon(open ? 'chevronDown' : 'chevronRight'),
      active ? t('session.tasks.active', { n: active }) : t('session.tasks.none'),
      h('span', { class: 'ez-faint' }, t('session.tasks.total', { n: list.length })),
    );
    el.dataset.active = active ? 'true' : 'false';
    el.replaceChildren(toggle, ...(open ? [h('div', { 'data-part': 'tasks-list' }, list.map(row))] : []));
  }

  return {
    el,
    activeCount,
    /** Tasks can only be stopped while the Claude process of the session runs. */
    alive: () => alive,
    /** @param {boolean} value */
    setAlive(value) {
      alive = value;
      render();
    },
    /** @param {AgentTask} task */
    upsert(task) {
      tasks.set(task.id, task);
      render();
    },
    /**
     * @param {AgentTask[]} list
     * @param {boolean} processAlive
     */
    reset(list, processAlive) {
      tasks.clear();
      for (const task of list) tasks.set(task.id, task);
      alive = processAlive;
      render();
    },
  };
}
