// Route /routines: prompts that run on a schedule.

import { ROUTINE_MODES } from '../core/constants.js';
import { errText } from '../core/errors.js';
import { fmtDateTime, fmtRelative } from '../core/format.js';
import { emptyState, iconAction, joinMeta, listRow, pageError, pageShell, primaryAction, rowList, rowSwitch } from '../core/page.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { selectField } from '../core/select.js';
import { confirmRemove, editSheet, field, fieldRow, openSheet } from '../core/sheet.js';
import { h, t } from '../core/ui.js';
import { runFields } from './run-fields.js';

/** What a new routine starts with. */
const DEFAULT_CRON = '0 8 * * *';
/** How many runs the history of a routine shows. */
const HISTORY = 200;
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
  const { client, state } = ctx;
  let alive = true;
  /** @type {Routine[]} */
  let routines = [];
  /** @type {TaskInfo[]} */
  let tasks = [];

  const listBox = rowList('routine-list', h('p', { class: 'ez-faint' }, t('common.loading')));
  const tasksBox = h('div', { 'data-part': 'task-list' });
  // "nothing yet" is only true once the daemon has said so
  let routinesLoaded = false,
    tasksLoaded = false;
  /** @type {Set<string>} the lists whose last load failed; the error line is theirs until both are back */
  const failedLoads = new Set();
  const err = pageError();
  const page = pageShell(ctx, {
    key: 'routines',
    title: t('nav.routines'),
    actions: [primaryAction('routine-new', t('routines.new'), () => openForm(null))],
  });
  page.append(
    err,
    h('section', { 'data-part': 'page-section', 'data-section': 'scheduled' }, listBox),
    h(
      'section',
      { 'data-part': 'page-section', 'data-section': 'recent' },
      h('div', { 'data-part': 'section-head' }, h('h2', {}, t('routines.recent'))),
      tasksBox,
    ),
  );
  outlet.append(page);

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
    if (!routinesLoaded) return;
    if (!routines.length) {
      listBox.replaceChildren(emptyState(t('routines.empty'), { key: 'routines' }));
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
        const runBtn = iconAction('routine-run', 'play', `${t('routines.runNow')}: ${r.name}`, async () => {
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
        });
        return listRow({
          part: 'routine-item',
          attrs: { 'data-routine': r.id, 'data-enabled': String(r.enabled) },
          lead: rowSwitch({
            part: 'routine-toggle',
            label: `${t('routines.enabled')}: ${r.name}`,
            checked: r.enabled,
            toggle: (enabled) => client.request('routines.update', { id: r.id, enabled }),
            fail,
          }),
          title: h('strong', { 'data-part': 'routine-name' }, r.name),
          detail: h('p', { 'data-part': 'routine-prompt', title: r.prompt }, r.prompt),
          meta: h(
            'p',
            { 'data-part': 'routine-meta' },
            joinMeta([
              words ? h('span', { 'data-part': 'routine-cron', title: r.cron }, words) : h('code', { 'data-part': 'routine-cron' }, r.cron),
              p
                ? h('span', { 'data-part': 'routine-profile' }, p.label)
                : h('span', { class: 'ez-badge', 'data-tone': 'danger' }, r.profileId),
              r.enabled && r.nextRunAt ? h('span', { 'data-part': 'routine-next' }, t('routines.next'), ' ', when(r.nextRunAt)) : null,
              r.lastRunAt
                ? h(
                    'span',
                    { 'data-part': 'routine-last' },
                    t('routines.last'),
                    ' ',
                    when(r.lastRunAt),
                    last
                      ? h(
                          'span',
                          { class: 'ez-badge', 'data-tone': TONE[last.status], 'data-part': 'routine-last-status' },
                          t(`routines.status.${last.status}`),
                        )
                      : null,
                    last ? sessionLink(last, 'routine-last-link') : null,
                  )
                : null,
            ]),
          ),
          actions: [
            runBtn,
            iconAction('routine-history', 'clock', `${t('routines.runs')}: ${r.name}`, () => openHistory(r)),
            iconAction('routine-edit', 'edit', `${t('routines.edit')}: ${r.name}`, () => openForm(r)),
          ],
        });
      }),
    );
  }

  /**
   * @param {TaskInfo} k
   * @param {string | null} source what it belongs to; null where that is clear already
   */
  const taskRow = (k, source) =>
    h(
      'li',
      { 'data-part': 'task-item', 'data-task': k.id, 'data-status': k.status },
      h('span', { class: 'ez-badge', 'data-tone': TONE[k.status] }, t(`routines.status.${k.status}`)),
      source === null ? null : h('span', { 'data-part': 'task-source' }, source),
      h('span', { class: 'ez-faint', 'data-part': 'task-time' }, k.startedAt ? fmtAbs(k.startedAt) : ''),
      k.summary ? h('span', { class: 'ez-muted', 'data-part': 'task-summary' }, k.summary) : null,
      sessionLink(k, 'task-link'),
    );

  /** Draws the open history again; null while none is open. @type {(() => void) | null} */
  let redrawHistory = null;
  /** Every run of one routine: the way to its sessions, wherever they are kept. @param {Routine} r */
  function openHistory(r) {
    const box = h('div', { 'data-part': 'routine-runs' }, h('p', { class: 'ez-faint' }, t('common.loading')));
    let loads = 0;
    const load = async () => {
      const mine = ++loads;
      try {
        const runs = await client.request('tasks.list', { routineId: r.id, limit: HISTORY });
        if (mine !== loads) return;
        box.replaceChildren(
          runs.length
            ? h(
                'ul',
                { 'data-part': 'task-items' },
                runs.map((k) => taskRow(k, null)),
              )
            : h('p', { class: 'ez-faint' }, t('routines.noRuns')),
        );
      } catch (e) {
        if (mine === loads) box.replaceChildren(h('p', { class: 'ez-error', role: 'alert' }, errText(e)));
      }
    };
    openSheet({
      title: r.name,
      part: 'routine-runs',
      body: [box],
      onClose: () => {
        if (redrawHistory === load) redrawHistory = null;
      },
    });
    redrawHistory = load;
    load();
  }

  // history
  function renderTasks() {
    if (!tasksLoaded) return;
    if (!tasks.length) {
      tasksBox.replaceChildren(emptyState(t('routines.noTasks'), { key: 'tasks' }));
      return;
    }
    /** @param {string} id */
    const nameOf = (id) => routines.find((r) => r.id === id)?.name ?? t('routines.manual');
    tasksBox.replaceChildren(
      h('ul', { 'data-part': 'task-items' }, ...tasks.map((k) => taskRow(k, k.routineId ? nameOf(k.routineId) : t('routines.manual')))),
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
    const place = selectField({
      id: id('sessions'),
      'data-part': 'routine-sessions-input',
      options: ['list', 'archive', 'hidden'].map((m) => ({ value: m, label: t(`routines.places.${m}`) })),
    });
    place.value = r?.sessions ?? 'list';
    editSheet({
      part: 'routine',
      parts: { form: 'routine-form', save: 'routine-save', cancel: 'routine-cancel', remove: 'routine-delete' },
      title: r ? t('routines.editTitle') : t('routines.newTitle'),
      saveLabel: t(r ? 'common.save' : 'routines.create'),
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
        ),
        fieldRow(field(t('routines.f.profile'), run.profile), field(t('routines.f.model'), run.model)),
        fieldRow(field(t('routines.f.permissionMode'), mode), field(t('routines.f.concurrency'), conc)),
        field(t('routines.f.sessions'), place),
        field(t('routines.f.cwd'), cwd, { hint: t('routines.f.cwdHint') }),
      ],
      remove: r
        ? {
            label: t('routines.delete'),
            run: () =>
              confirmRemove({
                title: t('routines.deleteTitle'),
                message: t('routines.confirmDelete', { name: r.name }),
                label: t('routines.delete'),
                request: () => client.request('routines.delete', { id: r.id }),
              }),
          }
        : undefined,
      extraState: () => run.picked(),
      // the list is redrawn while the sheet is open, which replaces the button that opened it
      refocus: () => (r ? controlIn(listBox, 'data-routine', r.id, 'routine-edit') : null),
      done: refreshRoutines,
      submit: () => {
        const body = {
          name: name.value.trim(),
          cron: cron.value.trim(),
          ...run.value(),
          cwd: cwd.value.trim(),
          prompt: prompt.value,
          permissionMode: mode.value,
          concurrency: conc.value,
          sessions: place.value,
        };
        return r ? client.request('routines.update', { id: r.id, ...body }) : client.request('routines.create', body);
      },
    });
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
    redrawHistory?.();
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
