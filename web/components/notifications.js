import { errText } from '../core/errors.js';
import { safeDecode } from '../core/paths.js';
import { h, icon, navigate, t } from '../core/ui.js';
import { handUndone } from '../core/undone.js';
import { modelLabel } from './model-picker.js';

const MAX_TOASTS = 5;
const AUTO_MS = 8000;

/**
 * A toast: `key` replaces an earlier one with the same key, `sid` adds a button to that session, `sticky` stays until dismissed,
 * `action` is a button of its own.
 * @typedef {{ key: string, tone?: 'success' | 'danger' | 'warning', title: string, body?: string, sid?: string | null, sticky?: boolean, action?: ToastAction }} ToastOptions
 * @typedef {{ label: string, part: string, run: () => void }} ToastAction
 */
/** @type {Record<NonNullable<ToastOptions['tone']>, IconName>} */
const TONE_ICON = { success: 'check', danger: 'x', warning: 'bell' };

/**
 * Toast stack + browser notifications for task.done, approvals in sessions that are not open, limit_reached errors and model switches.
 * @param {ViewContext} ctx
 * @returns {() => void} puts the stack back on the page, named in the current language
 */
export function mountNotifications(ctx) {
  const { client, state } = ctx;
  const box = h('div', { 'data-part': 'toasts', role: 'region', 'aria-live': 'polite' });
  // a redraw of the shell replaces the children of the body, and may come with another language
  const attach = () => {
    box.setAttribute('aria-label', t('notify.region'));
    if (!box.isConnected) document.body.append(box);
  };
  attach();
  /** @type {Map<string, HTMLDivElement>} dedupe key -> toast element */
  const byKey = new Map();
  /** @type {Map<string, number>} dedupe key -> timer that takes the toast away */
  const timers = new Map();

  const currentSid = () => {
    const sid = /^#\/s\/([^/?]+)/.exec(location.hash)?.[1];
    return sid ? safeDecode(sid) : null;
  };
  /** @param {string} sid */
  const titleOf = (sid) => state.get().sessions.find((s) => s.id === sid)?.title ?? t('notify.unknownSession');
  const canNotify = () => typeof Notification !== 'undefined';
  let askedPermission = false; // offer the permission button at most once per page load

  /** @param {string} key */
  function dismiss(key) {
    const el = byKey.get(key);
    if (!el) return;
    clearTimeout(timers.get(key));
    timers.delete(key);
    byKey.delete(key);
    el.remove();
  }

  /** @param {ToastOptions} opts */
  function toast(opts) {
    dismiss(opts.key);
    const { sid } = opts;
    const actions = h('div', { 'data-part': 'toast-actions' });
    const el = h(
      'div',
      { 'data-part': 'toast', 'data-tone': opts.tone ?? 'info' },
      h('span', { 'data-part': 'toast-icon', 'aria-hidden': 'true' }, icon(opts.tone ? TONE_ICON[opts.tone] : 'bell')),
      h(
        'div',
        { 'data-part': 'toast-body' },
        h('strong', { 'data-part': 'toast-title' }, opts.title),
        opts.body ? h('span', { class: 'ez-muted', 'data-part': 'toast-text' }, opts.body) : null,
        actions,
      ),
      h(
        'button',
        {
          class: 'ez-btn',
          'data-variant': 'ghost',
          'data-size': 'icon',
          type: 'button',
          'data-part': 'toast-close',
          'aria-label': t('notify.dismiss'),
          onclick: () => dismiss(opts.key),
        },
        icon('x'),
      ),
    );
    if (opts.action) {
      const { label, part, run } = opts.action;
      actions.append(h('button', { class: 'ez-btn', type: 'button', 'data-part': part, onclick: run }, label));
    }
    if (sid)
      actions.append(
        h(
          'button',
          {
            class: 'ez-btn',
            type: 'button',
            'data-part': 'toast-open',
            onclick: () => {
              navigate(`/s/${encodeURIComponent(sid)}`);
              dismiss(opts.key);
            },
          },
          t('notify.open'),
        ),
      );
    if (canNotify() && Notification.permission === 'default' && !askedPermission) {
      askedPermission = true;
      actions.append(
        h(
          'button',
          {
            class: 'ez-btn',
            type: 'button',
            'data-part': 'toast-enable',
            onclick: async (e) => {
              const btn = e.currentTarget; // gone from the event once the handler has returned
              btn.disabled = true;
              try {
                await Notification.requestPermission();
              } catch {
                // a refused prompt leaves the permission as it was
              }
              btn.remove();
            },
          },
          t('notify.enable'),
        ),
      );
    }
    byKey.set(opts.key, el);
    box.append(el);
    while (box.children.length > MAX_TOASTS) {
      const k = [...byKey].find(([, v]) => v === box.firstElementChild)?.[0];
      if (k) dismiss(k);
      else box.firstElementChild?.remove();
    }
    if (!opts.sticky) {
      const arm = () => {
        if (byKey.get(opts.key) !== el) return;
        clearTimeout(timers.get(opts.key));
        timers.set(
          opts.key,
          setTimeout(() => dismiss(opts.key), AUTO_MS),
        );
      };
      // a toast that is being read or used stays until the pointer and the focus have left it
      const hold = () => clearTimeout(timers.get(opts.key));
      el.addEventListener('pointerenter', hold);
      el.addEventListener('focusin', hold);
      el.addEventListener('pointerleave', () => {
        if (!el.contains(document.activeElement)) arm();
      });
      el.addEventListener('focusout', (e) => {
        if (!el.contains(/** @type {Node | null} */ (e.relatedTarget)) && !el.matches(':hover')) arm();
      });
      arm();
    }
    system(opts);
  }

  /** @param {ToastOptions} opts shown as a browser notification while the page is in the background */
  function system(opts) {
    if (!document.hidden || !canNotify() || Notification.permission !== 'granted') return;
    try {
      const n = new Notification(opts.title, { body: opts.body ?? '', tag: opts.key });
      n.onclick = () => {
        window.focus();
        if (opts.sid) navigate(`/s/${encodeURIComponent(opts.sid)}`);
        n.close();
      };
    } catch {
      /* some platforms only allow notifications via service workers */
    }
  }

  client.on('task.done', (e) => {
    const task = e.task;
    if (!task) return;
    const ok = task.status === 'done';
    if (ok && task.agentId) return; // the result waits under "To review" on the agents page
    toast({
      key: `task:${task.id}`,
      tone: ok ? 'success' : 'danger',
      sid: task.sessionId || null,
      title: t(ok ? 'notify.taskDone' : 'notify.taskFailed'),
      body: task.summary || titleOf(task.sessionId),
    });
  });
  client.on('session.approval', (e) => {
    const sid = e.sid;
    if (!document.hidden && currentSid() === sid) return;
    toast({
      key: `approval:${sid}`,
      tone: 'warning',
      sid,
      sticky: true,
      title: t('notify.approval'),
      body: t('notify.approvalBody', { tool: e.tool ?? '', session: titleOf(sid) }),
    });
  });
  client.on('session.error', (e) => {
    if (e.code !== 'limit_reached') return;
    if (!document.hidden && currentSid() === e.sid) return;
    toast({
      key: `limit:${e.sid}`,
      tone: 'danger',
      sid: e.sid,
      title: t('notify.limit'),
      body: t('notify.limitBody', { session: titleOf(e.sid) }),
    });
  });
  // Claude Code changed the model by itself: say so, also in the open session
  client.on('session.model', (e) => {
    const key = `model:${e.sid}`;
    // takes back the turn in which it happened, and hands its message to the composer of the session
    const undo = async () => {
      try {
        const res = await client.request('sessions.undoTo', { id: e.sid, messageId: e.messageId });
        dismiss(key);
        handUndone(e.sid, res);
        if (currentSid() !== e.sid) navigate(`/s/${encodeURIComponent(e.sid)}`);
      } catch (err) {
        toast({ key: `undo:${e.sid}`, tone: 'danger', title: t('session.undo.message'), body: errText(err) });
      }
    };
    toast({
      key,
      action: { label: t('session.undo.message'), part: 'toast-undo', run: undo },
      tone: 'warning',
      sid: currentSid() === e.sid ? null : e.sid,
      sticky: true,
      title: t('notify.modelSwitched', { from: modelLabel([], e.from), to: modelLabel([], e.to) }),
      body: t('notify.modelSwitchedBody', { session: titleOf(e.sid), category: e.category ? ` (${e.category})` : '' }),
    });
  });
  // a newer message, or the turn taken back: undoing from the toast would no longer mean that turn
  client.on('session.message', (e) => {
    if (e.message.role === 'user') dismiss(`model:${e.sid}`);
  });
  client.on('session.history', (e) => dismiss(`model:${e.sid}`));
  // an approval answered here or elsewhere drops its toast
  client.on('session.updated', (e) => {
    if (e.session && e.session.status !== 'waiting_approval') dismiss(`approval:${e.session.id}`);
  });
  // a component without the stack at hand raises its toast as an event
  window.addEventListener('ez:toast', (e) => toast(/** @type {CustomEvent<ToastOptions>} */ (e).detail));
  window.addEventListener('ez:route', () => {
    const sid = currentSid();
    if (sid) {
      dismiss(`approval:${sid}`);
      dismiss(`limit:${sid}`);
    }
  });
  return attach;
}
