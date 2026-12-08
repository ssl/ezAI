// The panel behind the update button in the menu.

import { claimPopover, placePopover, releasePopover } from '../core/choice-menu.js';
import { errText } from '../core/errors.js';
import { fmtDateTime } from '../core/format.js';
import { watchPopover } from '../core/popover.js';
import { h, t } from '../core/ui.js';
import { canApply, statusLine } from '../core/update.js';

/** How many commits are listed before the rest is summed up. */
const SHOWN = 8;

/**
 * `onStatus` gets every status the panel receives, so the badge on the button keeps up.
 * @param {HTMLElement} anchor
 * @param {Client} client
 * @param {(status: UpdateStatus) => void} [onStatus]
 */
export function openUpdatePanel(anchor, client, onStatus) {
  /** @type {UpdateStatus | null} */
  let status = null;
  /** @type {UpdatePhase | null} */
  let phase = null;
  /** What the last check or update of this panel failed with. @type {string | null} */
  let failed = null;
  let checking = false;
  let alive = true;

  const line = h('p', { 'data-part': 'update-status', role: 'status', 'aria-live': 'polite' }, t('common.loading'));
  const commits = h('ul', { 'data-part': 'update-commits' });
  const error = h('p', { class: 'ez-error', 'data-part': 'update-error', role: 'alert', hidden: true });
  const last = h('p', { class: 'ez-faint', 'data-part': 'update-last', hidden: true });
  const check = h(
    'button',
    { type: 'button', class: 'ez-btn', 'data-part': 'update-check', onclick: () => ask('update.check') },
    t('update.check'),
  );
  const apply = h(
    'button',
    {
      type: 'button',
      class: 'ez-btn',
      'data-variant': 'primary',
      'data-part': 'update-apply',
      hidden: true,
      onclick: () => ask('update.apply'),
    },
    t('update.apply'),
  );
  const menu = h(
    'div',
    { class: 'ez-popover', 'data-part': 'update-panel', role: 'dialog', 'aria-label': t('update.title'), tabindex: '-1' },
    h('h2', {}, t('update.title')),
    line,
    commits,
    error,
    last,
    h('div', { 'data-part': 'update-actions' }, check, apply),
  );

  function render() {
    if (!alive) return;
    const busy = checking || phase !== null || !!status?.applying;
    check.disabled = busy || !status;
    apply.disabled = busy;
    apply.hidden = !status || !canApply(status) || phase !== null;
    if (status) {
      const said = checking ? { key: 'update.checking' } : statusLine(status, phase);
      line.textContent = t(said.key, said.vars);
      line.dataset.state = phase ? 'applying' : status.state;
      const more = status.commits.length - SHOWN;
      commits.replaceChildren(
        ...status.commits
          .slice(0, SHOWN)
          .map((c) => h('li', { 'data-part': 'update-commit', title: c.sha }, h('code', {}, c.sha.slice(0, 7)), h('span', {}, c.subject))),
        ...(more > 0 ? [h('li', { class: 'ez-faint' }, t('update.more', { count: more }))] : []),
      );
      commits.hidden = status.commits.length === 0;
      const ended = status.last;
      const bad =
        ended && ended.result !== 'updated' ? `${t(`update.result.${ended.result}`)}${ended.error ? ` ${ended.error}` : ''}` : null;
      error.textContent = failed ?? bad ?? '';
      last.textContent = ended?.result === 'updated' ? t('update.lastUpdated', { when: fmtDateTime(ended.at) }) : '';
      // an update that touches the daemon cannot restart it here: say so before the button is pressed
      if (!last.textContent && !status.supervised && canApply(status)) last.textContent = t('update.unsupervised');
    } else error.textContent = failed ?? '';
    error.hidden = !error.textContent;
    last.hidden = !last.textContent;
    placePopover(menu, anchor, 300);
    // beside the rail rather than over its icons, where the screen has room for that
    const r = anchor.getBoundingClientRect();
    if (r.right + 8 + menu.offsetWidth <= window.innerWidth - 8)
      Object.assign(menu.style, {
        left: `${r.right + 8}px`,
        top: `${Math.max(8, r.bottom - menu.offsetHeight)}px`,
        maxHeight: `${window.innerHeight - 16}px`,
      });
  }

  /** @param {UpdateStatus} next */
  function took(next) {
    const first = !status;
    status = next;
    onStatus?.(next);
    // the check button is disabled until the first status, so the panel holds the focus until then
    if (first && document.activeElement === menu) queueMicrotask(() => alive && !check.disabled && check.focus());
  }

  /** @param {'update.status' | 'update.check' | 'update.apply'} op */
  async function ask(op) {
    failed = null;
    checking = op === 'update.check';
    if (op === 'update.apply') phase = 'fetch';
    render();
    try {
      // an update installs packages, which takes as long as it takes: its steps come in as update.progress
      took(await client.request(op, {}, op === 'update.apply' ? { timeoutMs: 0 } : undefined));
    } catch (e) {
      failed = t('update.failed', { message: errText(e) });
    }
    checking = false;
    // a restart still to come keeps its line until the page reloads
    if (phase !== 'restart') phase = null;
    render();
  }

  const offProgress = client.on('update.progress', (e) => {
    phase = e.phase;
    render();
  });

  /** @param {KeyboardEvent} e */
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
    anchor.focus();
  };
  function close() {
    if (!alive) return;
    alive = false;
    offProgress();
    unwatch();
    menu.remove();
    anchor.setAttribute('aria-expanded', 'false');
    releasePopover(close);
  }
  const unwatch = watchPopover({ within: () => [menu, anchor], onKey, close });
  document.body.append(menu);
  anchor.setAttribute('aria-expanded', 'true');
  claimPopover(close);
  render();
  menu.focus();
  ask('update.status');
  return close;
}
