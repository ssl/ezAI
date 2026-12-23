// Master: every session as a lane on one timeline, with its workers under it, and the console of the master beside it:
// the microphone that stays on, what is being said, a line to type, and the log of what the master heard and did.

import { errText } from '../core/errors.js';
import { fmtDateTime } from '../core/format.js';
import { masterHub } from '../core/master.js';
import { keepFocus } from '../core/refocus.js';
import { selectField } from '../core/select.js';
import { field, openSheet } from '../core/sheet.js';
import { h, icon, profileColorVar, t } from '../core/ui.js';

/** The time the lanes show, ending now. */
const WINDOW_MS = 15 * 60_000;
const TICK_MS = 2000;
const LEVELS = 12;

/** The time of day, as the page language writes it. @param {string | number} when */
const clock = (when) => fmtDateTime(when, { hour: '2-digit', minute: '2-digit' });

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

/** Where a time lies in the window, in percent of its width. @param {string | number} at @param {number} now */
const place = (at, now) =>
  Math.max(0, Math.min(100, ((Number(typeof at === 'string' ? Date.parse(at) : at) - (now - WINDOW_MS)) / WINDOW_MS) * 100));

/** 'mcp__browser__navigate' reads as 'browser navigate'. @param {string} tool */
const toolName = (tool) => tool.replace(/^mcp__/, '').replace(/__/g, ' ');

/** @param {LaneState | AgentTaskStatus} state */
const mark = (state) => {
  if (state === 'run' || state === 'running') return h('span', { class: 'ez-spin' });
  const name =
    state === 'completed' ? 'check' : state === 'failed' ? 'alert' : state === 'stopped' ? 'stop' : MARK[/** @type {LaneState} */ (state)];
  return name ? icon(name) : null;
};

/**
 * One line of the log for something the master did.
 * @param {MasterAction} a
 */
export function actionText(a) {
  return t(`master.actions.${a.do}`, { session: a.session ?? '' });
}

/** @type {View} */
export function masterView(_params, outlet, ctx) {
  ctx.setHeader('');
  const hub = masterHub(ctx.client);
  const profiles = () => ctx.state.get().profiles;

  // lanes
  const rows = h('ol', { 'data-part': 'master-rows' });
  const empty = h('p', { class: 'ez-faint', 'data-part': 'master-empty', hidden: true });
  const ticks = h('ol', { 'data-part': 'master-ticks', 'aria-hidden': 'true' });
  /** @type {Map<string, HTMLElement>} */
  const lanes = new Map();

  /** @param {MasterSession} s @param {number} now */
  function bars(s, now) {
    const state = laneState(s, now);
    const active = state === 'run' || state === 'wait';
    /** @type {HTMLElement[]} */
    const out = [];
    const from = s.turnStartedAt ?? s.turnEndedAt;
    const to = active ? now : (s.turnEndedAt ?? now);
    if (from && place(to, now) > 0) {
      const what = state === 'wait' ? s.approvals[0] : s.action;
      out.push(
        h(
          'div',
          {
            'data-part': 'lane-turn',
            'data-from': from,
            'data-to': active ? '' : String(to),
            'data-cut': place(from, now) <= 0 ? 'true' : null,
          },
          what ? h('b', {}, toolName(what.tool)) : null,
          what?.detail ? h('span', { class: 'ez-mono' }, what.detail) : null,
          !what && state !== 'run' ? h('span', {}, t(`master.status.${state}`)) : null,
        ),
      );
    }
    for (const w of s.workers) {
      if (w.endedAt && place(w.endedAt, now) <= 0) continue;
      out.push(
        h(
          'div',
          {
            'data-part': 'lane-worker',
            'data-status': w.status,
            'data-worker': w.id,
            'data-from': w.startedAt,
            'data-to': w.endedAt ?? '',
            title: [w.subagentType, w.lastTool, w.summary].filter(Boolean).join(', ') || null,
          },
          mark(w.status),
          h('span', {}, w.description || w.subagentType || w.type),
        ),
      );
    }
    return out;
  }

  /** @param {HTMLElement} lane @param {MasterSession} s @param {number} now */
  function fill(lane, s, now) {
    const state = laneState(s, now);
    const p = profiles().find((x) => x.id === s.profileId);
    lane.dataset.status = state;
    lane.replaceChildren(
      h(
        'div',
        { 'data-part': 'lane-plate' },
        h('a', { 'data-part': 'lane-title', href: `#/s/${encodeURIComponent(s.id)}` }, s.title || t('sidebar.untitled')),
        h('span', { 'data-part': 'lane-status' }, mark(state), t(`master.status.${state}`)),
        h(
          'p',
          { 'data-part': 'lane-meta' },
          h('span', { class: 'ez-dot', style: `background:${profileColorVar(p?.color ?? 4)}` }),
          h('span', {}, p?.label ?? s.profileId),
          h('span', {}, s.model),
          s.steps
            ? h(
                'span',
                { 'data-part': 'lane-steps', role: 'img', 'aria-label': t('master.steps', s.steps) },
                Array.from({ length: Math.min(s.steps.total, 12) }, (_, i) =>
                  h('i', {
                    'data-on':
                      i < Math.round((s.steps?.done ?? 0) * (Math.min(s.steps?.total ?? 0, 12) / (s.steps?.total || 1))) ? 'true' : null,
                  }),
                ),
                h('span', {}, `${s.steps.done}/${s.steps.total}`),
              )
            : null,
        ),
        s.approvals.length
          ? h(
              'div',
              { 'data-part': 'lane-ask' },
              h(
                'button',
                { class: 'ez-btn', type: 'button', 'data-part': 'lane-allow', onclick: () => hub.answer(s.id, true).catch(() => {}) },
                t('master.allow'),
              ),
              h(
                'button',
                { class: 'ez-btn', type: 'button', 'data-part': 'lane-deny', onclick: () => hub.answer(s.id, false).catch(() => {}) },
                t('master.deny'),
              ),
            )
          : null,
      ),
      h('div', { 'data-part': 'lane-track' }, bars(s, now)),
    );
    position(lane, now);
  }

  /** Puts the bars of a lane where they are now. @param {HTMLElement} root @param {number} now */
  function position(root, now) {
    for (const bar of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('[data-from]'))) {
      const from = place(bar.dataset.from ?? '', now);
      const to = bar.dataset.to ? place(/^\d+$/.test(bar.dataset.to) ? Number(bar.dataset.to) : bar.dataset.to, now) : 100;
      bar.style.setProperty('--from', String(from));
      bar.style.setProperty('--to', String(Math.max(to, from)));
      bar.hidden = to <= 0;
    }
  }

  function drawTicks(now = Date.now()) {
    ticks.replaceChildren(
      ...[3, 2, 1].map((n) => h('li', {}, clock(now - (n * WINDOW_MS) / 3))),
      h('li', { 'data-now': 'true' }, t('master.now')),
    );
  }

  function drawLanes() {
    const now = Date.now();
    const list = laneOrder(hub.sessions(), now);
    empty.hidden = !hub.loaded() || list.length > 0 || !!hub.error();
    empty.textContent = t('master.empty');
    keepFocus(rows, 'data-session', () => {
      for (const [id, el] of lanes)
        if (!list.some((s) => s.id === id)) {
          el.remove();
          lanes.delete(id);
        }
      list.forEach((s, i) => {
        let lane = lanes.get(s.id);
        if (!lane) {
          lane = h('li', { 'data-part': 'master-lane', 'data-session': s.id, 'data-new': hub.loaded() && lanes.size ? 'true' : null });
          lanes.set(s.id, lane);
        }
        fill(lane, s, now);
        if (rows.children[i] !== lane) rows.insertBefore(lane, rows.children[i] ?? null);
      });
    });
  }

  // console
  const micBtn = h('button', { type: 'button', 'data-part': 'master-mic', onclick: () => hub.toggleMic() }, icon('mic'));
  /** Read out, not shown: the field says what the microphone does. */
  const micState = h('p', { class: 'ez-sr', 'data-part': 'master-mic-state', role: 'status' });
  const levels = h(
    'div',
    { 'data-part': 'master-level', 'aria-hidden': 'true' },
    Array.from({ length: LEVELS }, () => h('i', {})),
  );
  /** @type {number[]} */
  const heard = Array.from({ length: LEVELS }, () => 0);
  /** The sentence being spoken: the last line of the thread while it is said. */
  const liveText = h('p', { 'data-part': 'master-live', 'aria-live': 'polite' });
  /** What became of a sentence that is no line of the log: not for the master, or it could not be sent. */
  const reply = h('p', { 'data-part': 'master-reply', role: 'status' });
  const input = h('input', {
    'data-part': 'master-input',
    type: 'text',
    autocomplete: 'off',
    maxlength: '2000',
    'aria-label': t('master.input'),
    placeholder: t('master.input'),
  });
  const formError = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'master-error' });
  const form = h(
    'form',
    {
      'data-part': 'master-form',
      onsubmit: (/** @type {Event} */ e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        input.value = '';
        fillState();
        formError.textContent = '';
        hub.say(text).catch((/** @type {unknown} */ err) => {
          formError.textContent = errText(err);
        });
      },
    },
    input,
    h(
      'button',
      {
        type: 'submit',
        'data-part': 'master-send',
        'aria-label': t('master.send'),
        title: t('master.send'),
      },
      icon('arrowUp'),
    ),
  );
  /** The send button is there only while there is something to send; the level of the microphone takes its place. */
  const fillState = () => form.setAttribute('data-empty', String(!input.value.trim()));
  input.addEventListener('input', fillState);
  fillState();
  const account = h('p', { class: 'ez-faint', 'data-part': 'master-account' });
  const log = h('ol', { 'data-part': 'master-log' });
  const clearBtn = h(
    'button',
    {
      class: 'ez-btn',
      'data-variant': 'ghost',
      'data-size': 'icon',
      type: 'button',
      'data-part': 'master-log-clear',
      'aria-label': t('master.logClear'),
      title: t('master.logClear'),
      onclick: () => hub.clear().catch(() => {}),
    },
    icon('trash'),
  );
  const logEmpty = h('p', { class: 'ez-faint', 'data-part': 'master-log-empty' }, t('master.logEmpty'));
  const thread = h('div', { 'data-part': 'master-logbox' }, h('h2', { class: 'ez-sr' }, t('master.log')), logEmpty, log, liveText, reply);

  function drawMic() {
    const state = hub.mic();
    const can = hub.canListen();
    micBtn.dataset.state = state;
    micBtn.disabled = !can && state === 'off';
    micBtn.setAttribute('aria-pressed', String(state !== 'off'));
    const label = !can && state === 'off' ? t('master.mic.none') : t(state === 'off' ? 'master.mic.on' : 'master.mic.off');
    micBtn.setAttribute('aria-label', label);
    micBtn.title = label;
    micState.textContent = !can && state === 'off' ? t('master.mic.none') : t(`master.mic.state.${state}`);
    micState.dataset.state = state;
    levels.hidden = state === 'off';
    // the field itself says what the microphone does
    input.placeholder = state === 'off' || state === 'starting' ? t('master.input') : t(`master.mic.state.${state}`);
  }
  function drawLevel() {
    heard.push(hub.level());
    heard.shift();
    Array.from(levels.children).forEach((bar, i) => {
      /** @type {HTMLElement} */ (bar).style.setProperty('--level', String(heard[i] ?? 0));
    });
  }
  function drawLive() {
    const { text, heard: forMaster } = hub.live();
    follow(() => {
      liveText.textContent = text;
      liveText.setAttribute('data-heard', String(forMaster));
      logEmpty.hidden = hub.entries().length > 0 || !!hub.note() || !!text;
    });
  }
  function drawSettings() {
    const a = hub.account();
    const p = a ? profiles().find((x) => x.id === a.profileId) : null;
    account.textContent = hub.error()
      ? `${t('master.loadFailed')}: ${hub.error()}`
      : a
        ? `${p?.label ?? a.profileId}, ${a.model}`
        : hub.loaded()
          ? t('master.noAccount')
          : '';
    account.setAttribute('data-missing', String(hub.loaded() && !a));
  }

  /** @param {MasterAction} a */
  const actionLine = (a) =>
    h(
      'p',
      { 'data-part': 'entry-action', 'data-state': a.state },
      a.state === 'failed' ? icon('alert') : a.state === 'done' ? icon('check') : null,
      // a plan that named no session the master knows has nothing to say but why it failed
      a.state === 'failed' && !a.session && a.do !== 'start' ? null : h('span', {}, actionText(a)),
      a.queued ? h('span', { class: 'ez-faint' }, t('master.queued')) : null,
      a.state === 'failed' ? h('span', { 'data-part': 'entry-error' }, a.error ?? t('master.failed')) : null,
      a.state === 'skipped' ? h('span', { class: 'ez-faint' }, t('master.skipped')) : null,
      // what was approved or waits is worth reading; a message sent is what the user just said
      a.state !== 'failed' && a.detail && (a.do === 'approve' || a.do === 'deny' || a.do === 'waits')
        ? h('span', { class: 'ez-mono', 'data-part': 'entry-detail' }, a.detail)
        : null,
    );

  /** One exchange: what the user said, then what the master made of it. @param {MasterEntry} e */
  function entryRow(e) {
    const said = e.actions[0]?.do === 'says' ? e.actions[0] : null;
    if (said)
      return h(
        'li',
        { 'data-part': 'master-entry', 'data-entry': e.id, 'data-state': e.state, 'data-feed': 'true', title: clock(e.at) },
        h(
          'p',
          { 'data-part': 'entry-feed' },
          h('a', { href: `#/s/${encodeURIComponent(said.sid ?? '')}` }, said.session ?? ''),
          h('span', {}, e.say),
        ),
      );
    const pending = e.state === 'confirm' ? e.actions.find((a) => a.state === 'pending') : null;
    return h(
      'li',
      { 'data-part': 'master-entry', 'data-entry': e.id, 'data-state': e.state, title: clock(e.at) },
      e.heard ? h('p', { 'data-part': 'entry-heard' }, e.heard) : null,
      h(
        'div',
        { 'data-part': 'entry-answer' },
        e.say ? h('p', { 'data-part': 'entry-say' }, e.say) : null,
        e.actions.filter((a) => a !== pending).map(actionLine),
        e.state === 'working' ? h('p', { 'data-part': 'entry-working' }, h('span', { class: 'ez-spin' }), t('master.working')) : null,
        e.unclear ? h('p', { 'data-part': 'entry-error' }, t('master.unclear')) : null,
        e.state === 'failed' && e.error ? h('p', { 'data-part': 'entry-error' }, e.error) : null,
        pending
          ? h(
              'div',
              { 'data-part': 'entry-ask' },
              h('p', {}, t('master.ask', { detail: pending.detail ?? '', session: pending.session ?? '' })),
              h(
                'button',
                {
                  class: 'ez-btn',
                  'data-variant': 'primary',
                  type: 'button',
                  'data-part': 'entry-yes',
                  onclick: () => hub.confirm(e.id, true).catch(() => {}),
                },
                t('master.yes'),
              ),
              h(
                'button',
                { class: 'ez-btn', type: 'button', 'data-part': 'entry-no', onclick: () => hub.confirm(e.id, false).catch(() => {}) },
                t('master.no'),
              ),
            )
          : null,
      ),
    );
  }
  /** The newest line is at the bottom, by the microphone: the thread follows it unless the user scrolled up to read. */
  const follow = (/** @type {() => void} */ draw) => {
    const atEnd = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40;
    draw();
    if (atEnd) thread.scrollTop = thread.scrollHeight;
  };
  function drawLog() {
    const list = hub.entries();
    const note = hub.note();
    follow(() => {
      reply.textContent = note?.text ?? '';
      reply.setAttribute('data-state', note?.tone === 'error' ? 'failed' : 'hint');
      logEmpty.hidden = list.length > 0 || !!note || !!hub.live().text;
      clearBtn.hidden = !list.length;
      keepFocus(log, 'data-entry', () => log.replaceChildren(...list.map(entryRow)));
    });
  }

  function openSettings() {
    const s = hub.settings();
    if (!s) return;
    /** @param {Partial<MasterSettings>} patch */
    const set = (patch) =>
      hub.set(patch).catch((/** @type {unknown} */ e) => {
        err.textContent = errText(e);
      });
    const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sheet-msg' });
    /** @param {string} id @param {string} part @param {boolean} checked @param {(on: boolean) => void} change */
    const toggle = (id, part, checked, change) => {
      const el = h('input', { class: 'ez-switch', type: 'checkbox', role: 'switch', id, 'data-part': part, checked });
      el.addEventListener('change', () => change(el.checked));
      return el;
    };
    const accountSel = selectField({
      id: 'master-set-account',
      'data-part': 'master-set-account',
      options: [
        { value: '', label: t('master.settings.auto') },
        ...profiles().map((p) => ({ value: p.id, label: p.label, dot: profileColorVar(p.color) })),
      ],
      value: s.profileId ?? '',
      onchange: () => {
        model.value = '';
        set({ profileId: accountSel.value || null });
      },
    });
    const model = h('input', {
      class: 'ez-input',
      id: 'master-set-model',
      'data-part': 'master-set-model',
      spellcheck: 'false',
      autocomplete: 'off',
      maxlength: '200',
      value: s.model ?? '',
      placeholder: hub.account()?.model ?? '',
      onchange: () =>
        set({ model: model.value.trim() || null, ...(accountSel.value ? {} : { profileId: hub.account()?.profileId ?? null }) }),
    });
    const word = h('input', {
      class: 'ez-input',
      id: 'master-set-word',
      'data-part': 'master-set-word',
      spellcheck: 'false',
      autocomplete: 'off',
      maxlength: '30',
      value: s.wakeWord,
      onchange: () => set({ wakeWord: word.value.trim() }),
    });
    const follow = selectField({
      id: 'master-set-follow',
      'data-part': 'master-set-follow',
      options: [0, 10, 20, 30, 60].map((n) => ({
        value: String(n),
        label: n ? t('master.settings.seconds', { n }) : t('master.settings.followOff'),
      })),
      value: String(s.followSec),
      onchange: () => set({ followSec: Number(follow.value) }),
    });
    const pause = selectField({
      id: 'master-set-pause',
      'data-part': 'master-set-pause',
      options: [500, 800, 1200, 2000, 3000].map((n) => ({ value: String(n), label: t('master.settings.seconds', { n: n / 1000 }) })),
      value: String(s.pauseMs),
      onchange: () => set({ pauseMs: Number(pause.value) }),
    });
    const confirm = selectField({
      id: 'master-set-confirm',
      'data-part': 'master-set-confirm',
      options: ['risky', 'always', 'never'].map((v) => ({ value: v, label: t(`master.settings.confirms.${v}`) })),
      value: s.confirm,
      onchange: () => set({ confirm: /** @type {MasterSettings['confirm']} */ (confirm.value) }),
    });
    openSheet({
      title: t('master.settings.title'),
      part: 'master',
      body: [
        field(t('master.settings.account'), accountSel),
        field(t('master.settings.model'), model),
        field(
          t('master.settings.wake'),
          toggle('master-set-wake', 'master-set-wake', s.wake, (on) => set({ wake: on })),
        ),
        field(t('master.settings.wakeWord'), word),
        field(t('master.settings.follow'), follow),
        field(t('master.settings.pause'), pause),
        field(
          t('master.settings.speak'),
          toggle('master-set-speak', 'master-set-speak', s.speak, (on) => set({ speak: on })),
        ),
        field(
          t('master.settings.report'),
          toggle('master-set-report', 'master-set-report', s.report, (on) => set({ report: on })),
        ),
        field(
          t('master.settings.feed'),
          toggle('master-set-feed', 'master-set-feed', s.feed, (on) => set({ feed: on })),
        ),
        field(t('master.settings.confirm'), confirm),
        err,
      ],
    });
  }

  const settingsBtn = h(
    'button',
    {
      class: 'ez-btn',
      'data-variant': 'ghost',
      'data-size': 'icon',
      type: 'button',
      'data-part': 'master-settings',
      'aria-label': t('master.settings.open'),
      title: t('master.settings.open'),
      onclick: openSettings,
    },
    icon('settings'),
  );

  outlet.replaceChildren(
    h(
      'div',
      { 'data-part': 'master' },
      h('h1', { class: 'ez-sr' }, t('nav.master')),
      h('section', { 'data-part': 'master-lanes' }, h('div', { 'data-part': 'master-axis' }, h('span', {}), ticks), rows, empty),
      h(
        'aside',
        { 'data-part': 'master-console' },
        h('div', { 'data-part': 'master-bar' }, account, clearBtn, settingsBtn),
        thread,
        h('div', { 'data-part': 'master-dock' }, micState, h('div', { 'data-part': 'master-head' }, micBtn, form, levels), formError),
      ),
    ),
  );

  drawTicks();
  drawLanes();
  drawMic();
  drawLive();
  drawSettings();
  drawLog();
  const off = hub.subscribe((what) => {
    if (what === 'sessions') drawLanes();
    else if (what === 'entries') drawLog();
    else if (what === 'mic') drawMic();
    else if (what === 'live') drawLive();
    else if (what === 'level') drawLevel();
    else {
      drawSettings();
      drawLanes();
    }
  });
  const offProfiles = ctx.state.subscribe(() => {
    drawSettings();
    drawLanes();
  });
  let minute = Math.floor(Date.now() / 60_000);
  const timer = setInterval(() => {
    const now = Date.now();
    position(rows, now);
    drawTicks(now);
    // a lane that was done a quarter of an hour ago goes to rest
    if (Math.floor(now / 60_000) !== minute) {
      minute = Math.floor(now / 60_000);
      drawLanes();
    }
  }, TICK_MS);
  return () => {
    off();
    offProfiles();
    clearInterval(timer);
  };
}
