// Route /routines: prompts that run on a schedule.

import { ROUTINE_MODES } from '../core/constants.js';
import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { fmtDateTime, fmtRelative } from '../core/format.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { selectField } from '../core/select.js';
import { dirtyGuard, field, fieldRow, openSheet, spacer } from '../core/sheet.js';
import { emptyState, h, icon, profileColorVar, t } from '../core/ui.js';
import { runFields } from './run-fields.js';

/** What a new routine starts with. */
const DEFAULT_CRON = '0 8 * * *';
const PRESETS = [
  { key: 'morning', cron: DEFAULT_CRON },
  { key: 'weekdays', cron: '0 9 * * 1-5' },
  { key: 'hourly', cron: '0 * * * *' },
];
/** @type {Record<TaskInfo['status'], string>} */
const TONE = { done: 'success', error: 'danger', running: 'accent', queued: 'warning' };

/** @param {string} iso */
const fmtAbs = (iso) => fmtDateTime(iso, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
/** @param {string} iso */
const when = (iso) => h('span', { 'data-part': 'routine-when', title: fmtAbs(iso) }, fmtRelative(iso));

/**
 * A cron line in words where it is one of the common shapes ("Weekdays at 09:00"); null when it is not.
 * @param {string} cron
 * @returns {string | null}
 */
function describeCron(cron) {
  const [m, hh, dom, mon, dow, ...more] = String(cron).trim().split(/\s+/);
  if (!m || !hh || !dom || !mon || !dow || more.length) return null; // exactly five fields
  /** @param {string} x */
  const num = (x) => /^\d{1,2}$/.test(x);
  /** @param {string} x */
  const step = (x) => /^\*\/(\d{1,2})$/.exec(x)?.[1];
  if (mon !== '*') return null;
  const anyDay = dom === '*' && dow === '*';
  if (num(m) && num(hh)) {
    const time = `${hh.padStart(2, '0')}:${m.padStart(2, '0')}`;
    if (anyDay) return t('routines.sched.daily', { time });
    if (dom === '*' && dow === '1-5') return t('routines.sched.weekdays', { time });
    if (dom === '*' && ['0,6', '6,0', '6,7'].includes(dow)) return t('routines.sched.weekends', { time });
    if (dom === '*' && /^[0-7]$/.test(dow))
      return t('routines.sched.weekly', {
        day: fmtDateTime(new Date(2024, 0, 7 + (Number(dow) % 7)), { weekday: 'long' }),
        time,
      });
    if (num(dom) && dow === '*') return t('routines.sched.monthly', { day: dom, time });
    return null;
  }
  if (!anyDay) return null;
  if (num(m) && hh === '*')
    return m === '0' || m === '00' ? t('routines.sched.hourly') : t('routines.sched.hourlyAt', { m: m.padStart(2, '0') });
  if (step(m) && hh === '*') return t('routines.sched.everyMin', { n: step(m) });
  if (num(m) && step(hh)) return t('routines.sched.everyHours', { n: step(hh) });
  return null;
}

/** @type {View} */
export function routinesView(_params, outlet, ctx) {
  ctx.setHeader(
    t('nav.routines'),
    h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'routine-new', onclick: () => openForm(null) },
      icon('plus'),
      t('routines.new'),
    ),
  );
  const { client, state } = ctx;
  let alive = true;
  /** @type {Routine[]} */
  let routines = [];
  /** @type {TaskInfo[]} */
  let tasks = [];

  const summary = h('p', { 'data-part': 'routines-summary' });
  const listBox = h('div', { 'data-part': 'routine-list' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  const tasksBox = h('div', { 'data-part': 'task-list' });
  // "nothing yet" is only true once the daemon has said so
  let routinesLoaded = false,
    tasksLoaded = false;
  /** @type {Set<string>} the lists whose last load failed; the error line is theirs until both are back */
  const failedLoads = new Set();
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'routine-error' });
  outlet.append(
    h(
      'div',
      { 'data-part': 'page', 'data-page': 'routines' },
      err,
      h(
        'section',
        { 'data-part': 'page-section', 'data-section': 'scheduled' },
        h('div', { 'data-part': 'section-head' }, h('h2', {}, t('routines.scheduled')), summary),
        listBox,
      ),
      h(
        'section',
        { 'data-part': 'page-section', 'data-section': 'recent' },
        h('div', { 'data-part': 'section-head' }, h('h2', {}, t('routines.recent'))),
        tasksBox,
      ),
    ),
  );

  /** @param {unknown} e */
  const fail = (e) => {
    failedLoads.clear(); // what is said from here on is about an action
    err.textContent = errText(e);
  };
  /**
   * @param {string} list
   * @param {unknown} e
   */
  const failLoad = (list, e) => {
    fail(e);
    failedLoads.add(list);
  };
  /** @param {string} list */
  const loadOk = (list) => {
    if (failedLoads.delete(list) && !failedLoads.size) err.textContent = '';
  };
  /** @param {string} id */
  const profileOf = (id) => state.get().profiles.find((p) => p.id === id);
  /**
   * @param {TaskInfo} k
   * @param {string} part
   */
  const sessionLink = (k, part) =>
    k.sessionId ? h('a', { href: `#/s/${encodeURIComponent(k.sessionId)}`, 'data-part': part }, t('routines.openSession')) : null;

  // list
  function renderList() {
    const on = routines.filter((r) => r.enabled).length;
    summary.textContent = routines.length ? t('routines.summary', { on, n: routines.length }) : '';
    if (!routinesLoaded) return;
    if (!routines.length) {
      listBox.replaceChildren(emptyState(t('routines.emptyTitle'), t('routines.empty'), 'routines'));
      return;
    }
    keepFocus(listBox, 'data-routine', drawList);
  }
  function drawList() {
    listBox.replaceChildren(
      ...routines.map((r) => {
        const p = profileOf(r.profileId);
        const last = tasks.find((k) => k.routineId === r.id);
        const words = describeCron(r.cron);
        const toggle = h('input', {
          class: 'ez-switch',
          type: 'checkbox',
          role: 'switch',
          'data-part': 'routine-toggle',
          'aria-label': `${t('routines.enabled')}: ${r.name}`,
          checked: r.enabled,
          onchange: async () => {
            try {
              await client.request('routines.update', { id: r.id, enabled: toggle.checked });
            } catch (e) {
              toggle.checked = !toggle.checked;
              fail(e);
            }
          },
        });
        const runBtn = h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'ghost',
            'data-size': 'icon',
            type: 'button',
            'data-part': 'routine-run',
            'aria-label': `${t('routines.runNow')}: ${r.name}`,
            title: t('routines.runNow'),
            onclick: async () => {
              runBtn.disabled = true;
              failedLoads.clear();
              err.textContent = '';
              try {
                const res = await client.request('routines.run', { id: r.id });
                if ('skipped' in res && res.skipped) err.textContent = t('routines.skipped');
              } catch (e) {
                fail(e);
              }
              runBtn.disabled = false;
            },
          },
          icon('play'),
        );
        return h(
          'article',
          { 'data-part': 'routine-item', 'data-routine': r.id, 'data-enabled': String(r.enabled) },
          toggle,
          h(
            'div',
            { 'data-part': 'routine-main' },
            h(
              'div',
              { 'data-part': 'routine-head' },
              h('strong', { 'data-part': 'routine-name' }, r.name),
              words ? h('span', { 'data-part': 'routine-cron', title: r.cron }, words) : h('code', { 'data-part': 'routine-cron' }, r.cron),
              p
                ? h(
                    'span',
                    { 'data-part': 'routine-profile' },
                    h('span', { class: 'ez-dot', style: { background: profileColorVar(p.color) } }),
                    p.label,
                  )
                : h('span', { class: 'ez-badge', 'data-tone': 'danger' }, r.profileId),
            ),
            h('p', { 'data-part': 'routine-prompt', title: r.prompt }, r.prompt.length > 160 ? `${r.prompt.slice(0, 159)}…` : r.prompt),
            h(
              'dl',
              { 'data-part': 'routine-meta' },
              h(
                'div',
                {},
                h('dt', {}, t('routines.next')),
                h(
                  'dd',
                  { 'data-part': 'routine-next' },
                  r.enabled && r.nextRunAt ? when(r.nextRunAt) : t(r.enabled ? 'routines.never' : 'routines.off'),
                ),
              ),
              h(
                'div',
                {},
                h('dt', {}, t('routines.last')),
                h(
                  'dd',
                  { 'data-part': 'routine-last' },
                  r.lastRunAt ? when(r.lastRunAt) : t('routines.never'),
                  last
                    ? h(
                        'span',
                        { class: 'ez-badge', 'data-tone': TONE[last.status], 'data-part': 'routine-last-status' },
                        t(`routines.status.${last.status}`),
                      )
                    : null,
                  last ? sessionLink(last, 'routine-last-link') : null,
                ),
              ),
            ),
          ),
          h(
            'div',
            { 'data-part': 'row-actions' },
            runBtn,
            h(
              'button',
              {
                class: 'ez-btn',
                'data-variant': 'ghost',
                'data-size': 'icon',
                type: 'button',
                'data-part': 'routine-edit',
                'aria-label': `${t('routines.edit')}: ${r.name}`,
                title: t('routines.edit'),
                onclick: () => openForm(r),
              },
              icon('edit'),
            ),
          ),
        );
      }),
    );
  }

  // history
  function renderTasks() {
    if (!tasksLoaded) return;
    if (!tasks.length) {
      tasksBox.replaceChildren(emptyState(t('routines.noTasksTitle'), t('routines.noTasks'), 'tasks'));
      return;
    }
    /** @param {string} id */
    const nameOf = (id) => routines.find((r) => r.id === id)?.name ?? t('routines.manual');
    tasksBox.replaceChildren(
      h(
        'ul',
        { 'data-part': 'task-items' },
        ...tasks.map((k) =>
          h(
            'li',
            { 'data-part': 'task-item', 'data-task': k.id, 'data-status': k.status },
            h('span', { class: 'ez-badge', 'data-tone': TONE[k.status] }, t(`routines.status.${k.status}`)),
            h('span', { 'data-part': 'task-source' }, k.routineId ? nameOf(k.routineId) : t('routines.manual')),
            h('span', { class: 'ez-faint', 'data-part': 'task-time' }, k.startedAt ? fmtAbs(k.startedAt) : ''),
            k.summary ? h('span', { class: 'ez-muted', 'data-part': 'task-summary' }, k.summary) : null,
            sessionLink(k, 'task-link'),
          ),
        ),
      ),
    );
  }

  /** @param {Routine | null} r null makes a new one */
  function openForm(r) {
    err.textContent = '';
    /** @param {string} k */
    const id = (k) => `rt-${k}`;
    const name = h('input', {
      class: 'ez-input',
      id: id('name'),
      'data-part': 'routine-name-input',
      value: r?.name ?? '',
      required: true,
      maxlength: 200,
      placeholder: t('routines.f.namePlaceholder'),
    });
    const prompt = h(
      'textarea',
      {
        class: 'ez-textarea',
        id: id('prompt'),
        'data-part': 'routine-prompt-input',
        rows: 6,
        required: true,
        placeholder: t('routines.f.promptPlaceholder'),
      },
      r?.prompt ?? '',
    );
    const cron = h('input', {
      class: 'ez-input',
      id: id('cron'),
      'data-part': 'routine-cron-input',
      value: r?.cron ?? DEFAULT_CRON,
      required: true,
      spellcheck: 'false',
      autocomplete: 'off',
    });
    const words = h('p', { 'data-part': 'cron-words', 'aria-live': 'polite' });
    const presets = h(
      'div',
      { 'data-part': 'cron-presets', role: 'group', 'aria-label': t('routines.f.cron') },
      PRESETS.map((p) =>
        h(
          'button',
          {
            class: 'ez-pill',
            type: 'button',
            'data-preset': p.key,
            'aria-pressed': 'false',
            onclick: () => {
              cron.value = p.cron;
              paintCron();
            },
          },
          t(`routines.presets.${p.key}`),
        ),
      ),
    );
    const paintCron = () => {
      const v = cron.value.trim();
      words.textContent = describeCron(v) ?? t('routines.cronCustom');
      for (const b of presets.querySelectorAll('button')) {
        const on = String(PRESETS.find((p) => p.key === b.dataset.preset)?.cron === v);
        b.dataset.active = on;
        b.setAttribute('aria-pressed', on);
      }
    };
    cron.addEventListener('input', paintCron);
    paintCron();
    const run = runFields(ctx, {
      profileId: r?.profileId,
      model: r?.model ?? '',
      profilePart: 'routine-profile-input',
      modelPart: 'routine-model-input',
      idPrefix: 'rt',
    });
    const cwd = h('input', {
      class: 'ez-input',
      id: id('cwd'),
      'data-part': 'routine-cwd-input',
      value: r?.cwd ?? '',
      placeholder: '~/Projects/…',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    const mode = selectField({
      id: id('permissionMode'),
      'data-part': 'routine-mode-input',
      options: ROUTINE_MODES.map((m) => ({ value: m, label: t(`routines.modes.${m}`) })),
    });
    mode.value = r?.permissionMode ?? 'plan';
    const conc = selectField({
      id: id('concurrency'),
      'data-part': 'routine-concurrency-input',
      options: ['skip', 'queue'].map((m) => ({ value: m, label: t(`routines.concurrency.${m}`) })),
    });
    conc.value = r?.concurrency ?? 'skip';
    const ferr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sheet-msg' });
    const save = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': 'routine-save' },
      t(r ? 'common.save' : 'routines.create'),
    );
    const del = r
      ? h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'danger',
            type: 'button',
            'data-part': 'routine-delete',
            onclick: async () => {
              if (
                !(await confirmDialog({
                  title: t('routines.deleteTitle'),
                  message: t('routines.confirmDelete', { name: r.name }),
                  confirmLabel: t('routines.delete'),
                  danger: true,
                }))
              )
                return;
              try {
                await client.request('routines.delete', { id: r.id });
                sheet.close();
                await refreshRoutines();
              } catch (e) {
                ferr.textContent = errText(e);
              }
            },
          },
          t('routines.delete'),
        )
      : null;
    let guard = () => false;
    const sheet = openSheet({
      title: r ? t('routines.editTitle') : t('routines.newTitle'),
      part: 'routine',
      formPart: 'routine-form',
      guard: () => guard(),
      body: [
        field(t('routines.f.name'), name),
        field(t('routines.f.prompt'), prompt),
        h(
          'div',
          { 'data-part': 'field', 'data-field': 'cron' },
          h('label', { class: 'ez-label', for: id('cron') }, t('routines.f.cron')),
          presets,
          cron,
          words,
          h('p', { 'data-part': 'field-hint' }, t('routines.cronHelp')),
        ),
        fieldRow(field(t('routines.f.profile'), run.profile), field(t('routines.f.model'), run.model)),
        fieldRow(field(t('routines.f.permissionMode'), mode), field(t('routines.f.concurrency'), conc)),
        field(t('routines.f.cwd'), cwd, { hint: t('routines.f.cwdHint') }),
        ferr,
      ],
      foot: [
        del,
        spacer(),
        h('button', { class: 'ez-btn', type: 'button', 'data-part': 'routine-cancel', onclick: () => sheet.close() }, t('common.cancel')),
        save,
      ],
      // the list is redrawn while the sheet is open, which replaces the button that opened it
      onClose: () => (r ? controlIn(listBox, 'data-routine', r.id, 'routine-edit') : null)?.focus(),
      onSubmit: async () => {
        ferr.textContent = '';
        const body = {
          name: name.value.trim(),
          cron: cron.value.trim(),
          ...run.value(),
          cwd: cwd.value.trim(),
          prompt: prompt.value,
          permissionMode: mode.value,
          concurrency: conc.value,
        };
        save.disabled = true;
        try {
          if (r) await client.request('routines.update', { id: r.id, ...body });
          else await client.request('routines.create', body);
          sheet.close();
          await refreshRoutines();
        } catch (er) {
          save.disabled = false;
          ferr.textContent = errText(er);
        }
      },
    });
    guard = dirtyGuard(sheet.body, () => run.picked());
  }

  let routineLoads = 0,
    taskLoads = 0;
  const refreshRoutines = async () => {
    const mine = ++routineLoads;
    try {
      const next = await client.request('routines.list');
      if (!alive || mine !== routineLoads) return; // an older answer must not overwrite a newer one
      routines = next;
      routinesLoaded = true;
      loadOk('routines');
      renderList();
      renderTasks();
    } catch (e) {
      if (!alive || mine !== routineLoads) return;
      failLoad('routines', e);
      if (!routinesLoaded) listBox.replaceChildren();
    }
  };
  const refreshTasks = async () => {
    const mine = ++taskLoads;
    try {
      const next = await client.request('tasks.list', { limit: 20 });
      if (!alive || mine !== taskLoads) return;
      tasks = next;
      tasksLoaded = true;
      loadOk('tasks');
      renderTasks();
      renderList();
    } catch (e) {
      if (!alive || mine !== taskLoads) return;
      failLoad('tasks', e);
    }
  };
  refreshRoutines();
  refreshTasks();

  /** @param {{ task: TaskInfo }} e */
  const onTask = (e) => {
    const i = tasks.findIndex((x) => x.id === e.task.id);
    if (i >= 0) tasks[i] = e.task;
    else tasks.unshift(e.task);
    tasks = tasks.slice(0, 20);
    tasksLoaded = true;
    renderTasks();
    renderList();
  };
  const offs = [
    client.on('task.updated', onTask),
    client.on('task.done', onTask),
    client.on('routine.updated', refreshRoutines),
    client.on('routine.deleted', refreshRoutines),
    client.on('reconnected', () => {
      refreshRoutines();
      refreshTasks();
    }),
  ];
  const tick = setInterval(() => {
    renderList();
  }, 30_000); // keep relative times fresh
  return () => {
    alive = false;
    clearInterval(tick);
    for (const off of offs) off();
  };
}
