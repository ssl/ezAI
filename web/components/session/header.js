import { fmtNumber } from '../../core/format.js';
import { h, icon, t } from '../../core/ui.js';

/** Statuses that get a badge, with its tone. @type {Partial<Record<SessionStatus, string>>} */
const STATUS_TONES = { limit_reached: 'danger', error: 'danger' };

/** @param {string} path */
const shortPath = (path) => {
  const parts = path.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
};

/** @typedef {{ in: number, out: number, cost: number }} SessionUsage */

/**
 * "1,200 in · 300 out · $0.012"
 * @param {SessionUsage} usage
 * @returns {string}
 */
export function usageText(usage) {
  const tokens = t('session.usage', { in: fmtNumber(usage.in), out: fmtNumber(usage.out) });
  if (!(usage.cost > 0)) return tokens;
  const digits = usage.cost < 1 ? 3 : 2;
  const cost = fmtNumber(usage.cost, { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${tokens} · ${cost}`;
}

/**
 * @param {ContextFill} context
 * @returns {string}
 */
export const contextTitle = (context) => t('session.context.title', { used: fmtNumber(context.used), window: fmtNumber(context.window) });

/** @param {ContextFill | null | undefined} context */
function contextMeter(context) {
  if (!context?.window) return null;
  const ratio = Math.min(1, context.used / context.window);
  const percent = Math.round(ratio * 100);
  const level = ratio > 0.9 ? 'high' : ratio > 0.7 ? 'mid' : 'low';
  return h(
    'span',
    {
      'data-part': 'context-meter',
      'data-level': level,
      role: 'meter',
      'aria-label': t('session.context.label'),
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': String(percent),
      title: contextTitle(context),
    },
    h('span', { 'data-part': 'context-track' }, h('span', { 'data-part': 'context-bar', style: { width: `${ratio * 100}%` } })),
    h('span', { 'data-part': 'context-text', class: 'ez-faint ez-mono' }, `${percent}%`),
  );
}

/** @param {SessionGoal | null | undefined} goal */
function goalPill(goal) {
  if (!goal) return null;
  const title = goal.lastReason ? `${goal.condition}\n${goal.lastReason}` : goal.condition;
  return h(
    'span',
    { class: 'ez-pill', 'data-part': 'session-goal', title },
    icon('flag'),
    h('span', { 'data-part': 'goal-text' }, goal.condition),
    goal.iterations ? h('span', { class: 'ez-faint ez-mono' }, `×${goal.iterations}`) : null,
  );
}

/**
 * How many memory blocks this session's account is told, as a link to the memory page; nothing when none apply.
 * @param {number} count
 */
export function memoryLink(count) {
  if (!count) return null;
  const label = t(count === 1 ? 'memory.appliesOne' : 'memory.appliesMany', { count });
  return h(
    'a',
    { class: 'ez-pill', href: '#/memory', 'data-part': 'session-memory', 'aria-label': label, title: label },
    icon('book'),
    h('span', { 'data-part': 'session-memory-count', class: 'ez-mono' }, String(count)),
  );
}

/** @param {SessionStatus} status */
function statusBadge(status) {
  const tone = STATUS_TONES[status];
  if (!tone) return null;
  return h(
    'span',
    { class: 'ez-badge', 'data-part': 'session-status', 'data-status': status, 'data-tone': tone },
    t(`session.status.${status}`),
  );
}

/**
 * `usageEl` is kept by the caller, so token counts can tick without a full repaint.
 * @param {{ session: Session, goal: SessionGoal | null | undefined, memory: number, usageEl: HTMLElement, paneOpen: boolean, onTogglePane: () => void, onActions: (anchor: HTMLElement) => void, computerOn: boolean, onComputerOff: () => void }} view
 * @returns {(HTMLElement | null)[]}
 */
export function headerNodes({ session, goal, memory, usageEl, paneOpen, onTogglePane, onActions, computerOn, onComputerOff }) {
  return [
    session.cwd ? h('span', { 'data-part': 'session-cwd', class: 'ez-mono ez-muted', title: session.cwd }, shortPath(session.cwd)) : null,
    statusBadge(session.status),
    goalPill(goal),
    memoryLink(memory),
    usageEl,
    contextMeter(session.context),
    computerOn
      ? h(
          'button',
          {
            type: 'button',
            class: 'ez-btn',
            'data-variant': 'ghost',
            'data-size': 'icon',
            'data-part': 'computer-toggle',
            'aria-pressed': 'true',
            'aria-label': t('computer.turnOff'),
            title: t('computer.active'),
            onclick: onComputerOff,
          },
          icon('monitor'),
        )
      : null,
    session.browser
      ? h(
          'button',
          {
            type: 'button',
            class: 'ez-btn',
            'data-variant': 'ghost',
            'data-size': 'icon',
            'data-part': 'browser-toggle',
            'aria-pressed': String(paneOpen),
            'aria-label': t('browser.toggle'),
            title: t('browser.toggle'),
            onclick: onTogglePane,
          },
          icon('globe'),
        )
      : null,
    h(
      'button',
      {
        type: 'button',
        class: 'ez-btn',
        'data-variant': 'ghost',
        'data-size': 'icon',
        'data-part': 'session-actions',
        'data-menu-align': 'end',
        'aria-label': t('session.actions.label'),
        'aria-haspopup': 'menu',
        'aria-expanded': 'false',
        onclick: (e) => onActions(e.currentTarget),
      },
      '⋯',
    ),
  ];
}
