// Route /agents: named workers that take jobs.

import { AGENT_MODES } from '../core/constants.js';
import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { controlIn, keepFocus } from '../core/refocus.js';
import { selectField } from '../core/select.js';
import { dirtyGuard, field, fieldRow, openSheet, spacer } from '../core/sheet.js';
import { emptyState, h, icon, profileColorVar, t } from '../core/ui.js';
import { runFields } from './run-fields.js';

/** @type {Record<AgentJob['status'], string>} */
const JOB_TONE = { todo: 'warning', running: 'accent', review: 'accent', done: 'success', error: 'danger' };
/** @type {Record<Agent['status'], string>} */
const AGENT_TONE = { working: 'accent', idle: 'success', paused: 'warning' };
/**
 * @param {string} s
 * @param {number} n
 */
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** @type {View} */
export function agentsView(_params, outlet, ctx) {
  const { client, state } = ctx;
  let alive = true;
  /** @type {Agent[]} */
  let agents = [];
  /** @type {AgentJob[]} */
  let jobs = [];
  /** @type {string | null} agent id whose "new job" form is open */
  let jobFor = null;
  /** @type {Map<string, HTMLFormElement>} agent id -> open job form, kept across renders so typing is not lost */
  const jobForms = new Map();
  /** @type {Map<string, { box: HTMLDivElement, note: HTMLInputElement }>} job id -> the "send back" row */
  const sendBacks = new Map();

  ctx.setHeader(
    t('nav.agents'),
    h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'agent-add', onclick: () => openForm(null) },
      icon('plus'),
      t('agents.add'),
    ),
  );

  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'agents-error' });
  const reviewBox = h('section', { 'data-part': 'page-section', 'data-section': 'review', hidden: true });
  const agentsBox = h('div', { 'data-part': 'agents-list' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  const summary = h('p', { 'data-part': 'agents-summary' });
  outlet.append(
    h(
      'div',
      { 'data-part': 'page', 'data-page': 'agents' },
      err,
      reviewBox,
      h(
        'section',
        { 'data-part': 'page-section', 'data-section': 'agents' },
        h('div', { 'data-part': 'section-head' }, h('h2', {}, t('agents.listTitle')), summary),
        h('p', { 'data-part': 'agents-intro' }, t('agents.intro')),
        agentsBox,
      ),
    ),
  );

  let loaded = false,
    loadFailed = false;
  /** @param {unknown} e */
  const fail = (e) => {
    loadFailed = false; // what is said from here on is about an action
    err.textContent = errText(e);
  };
  /** @param {string} id */
  const profileOf = (id) => state.get().profiles.find((p) => p.id === id);
  /** @param {string} id */
  const agentOf = (id) => agents.find((a) => a.id === id);
  /**
   * @param {string} text
   * @param {string} [tone]
   * @param {string} [part]
   */
  const badge = (text, tone, part) =>
    h('span', { class: 'ez-badge', ...(tone ? { 'data-tone': tone } : {}), ...(part ? { 'data-part': part } : {}) }, text);
  /** @param {AgentJob} j */
  const sessionLink = (j) =>
    j.sessionId ? h('a', { href: `#/s/${encodeURIComponent(j.sessionId)}`, 'data-part': 'job-link' }, t('agents.jobs.openSession')) : null;
  /** @param {() => unknown} fn what it throws lands in the error line */
  const act = async (fn) => {
    loadFailed = false;
    err.textContent = '';
    try {
      await fn();
    } catch (e) {
      fail(e);
    }
  };

  // review: finished jobs wait for approval
  function renderReview() {
    const list = jobs.filter((j) => j.status === 'review');
    // a job that comes back for review starts with a closed, empty note
    for (const id of sendBacks.keys()) if (!list.some((j) => j.id === id)) sendBacks.delete(id);
    reviewBox.hidden = !list.length;
    if (!list.length) {
      reviewBox.replaceChildren();
      return;
    }
    keepFocus(reviewBox, 'data-job', () => drawReview(list));
  }
  /** @param {AgentJob[]} list */
  function drawReview(list) {
    reviewBox.replaceChildren(
      h(
        'div',
        { 'data-part': 'section-head' },
        h(
          'h2',
          {},
          t('agents.review.title'),
          h('span', { class: 'ez-badge', 'data-tone': 'warning', 'data-part': 'review-count' }, String(list.length)),
        ),
      ),
      h(
        'div',
        { 'data-part': 'review-list' },
        ...list.map((j) => {
          let sb = sendBacks.get(j.id);
          if (!sb) {
            const n = h('input', {
              class: 'ez-input',
              'data-part': 'job-note',
              'aria-label': t('agents.review.note'),
              placeholder: t('agents.review.notePlaceholder'),
              maxlength: 2000,
            });
            sb = {
              note: n,
              box: h(
                'div',
                { 'data-part': 'job-sendback', hidden: true },
                n,
                h(
                  'button',
                  {
                    class: 'ez-btn',
                    type: 'button',
                    'data-part': 'job-send',
                    onclick: () =>
                      act(async () => {
                        if (!n.value.trim()) {
                          n.focus();
                          return;
                        }
                        await client.request('agents.jobDecide', { id: j.id, decision: 'revise', note: n.value });
                      }),
                  },
                  t('agents.review.send'),
                ),
              ),
            };
            sendBacks.set(j.id, sb);
          }
          const { note, box: sendBack } = sb;
          const result = h('div', { 'data-part': 'job-result', 'data-open': 'false' }, j.result || t('agents.review.noResult'));
          const more = h(
            'button',
            {
              class: 'ez-link',
              type: 'button',
              'data-part': 'job-more',
              onclick: () => {
                const open = result.dataset.open !== 'true';
                result.dataset.open = String(open);
                more.textContent = open ? t('agents.review.less') : t('agents.review.more');
              },
            },
            t('agents.review.more'),
          );
          return h(
            'article',
            { 'data-part': 'review-item', 'data-job': j.id },
            h(
              'div',
              { 'data-part': 'review-top' },
              h(
                'div',
                { 'data-part': 'job-head' },
                h('strong', {}, j.title),
                h('span', { class: 'ez-faint' }, agentOf(j.agentId)?.name ?? ''),
              ),
              h(
                'div',
                { 'data-part': 'job-actions' },
                h(
                  'button',
                  {
                    class: 'ez-btn',
                    'data-variant': 'ghost',
                    type: 'button',
                    'data-part': 'job-revise',
                    onclick: () => {
                      sendBack.hidden = !sendBack.hidden;
                      if (!sendBack.hidden) note.focus();
                    },
                  },
                  t('agents.review.revise'),
                ),
                h(
                  'button',
                  {
                    class: 'ez-btn',
                    'data-variant': 'primary',
                    type: 'button',
                    'data-part': 'job-approve',
                    onclick: () => act(() => client.request('agents.jobDecide', { id: j.id, decision: 'approve' })),
                  },
                  icon('check'),
                  t('agents.review.approve'),
                ),
              ),
            ),
            result,
            h('div', { 'data-part': 'review-links' }, more, sessionLink(j)),
            sendBack,
          );
        }),
      ),
    );
  }

  /** @param {Agent} a */
  function jobForm(a) {
    const open = jobForms.get(a.id);
    if (open) return open;
    const title = h('input', {
      class: 'ez-input',
      'data-part': 'job-title',
      'aria-label': t('agents.jobs.titleLabel'),
      placeholder: t('agents.jobs.titlePlaceholder'),
      maxlength: 300,
      required: true,
    });
    const desc = h('textarea', {
      class: 'ez-textarea',
      'data-part': 'job-desc',
      'aria-label': t('agents.jobs.descLabel'),
      placeholder: t('agents.jobs.descPlaceholder'),
      rows: 3,
    });
    const create = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': 'job-create' },
      t('agents.jobs.create'),
    );
    const closeJob = () => {
      jobFor = null;
      jobForms.delete(a.id);
      renderAgents();
    };
    const form = h(
      'form',
      {
        'data-part': 'job-form',
        onsubmit: async (e) => {
          e.preventDefault();
          if (!title.value.trim() || create.disabled) return;
          create.disabled = true; // a second Enter would give the job twice
          await act(async () => {
            await client.request('agents.jobCreate', { agentId: a.id, title: title.value.trim(), description: desc.value });
            closeJob();
          });
          create.disabled = false;
        },
        onkeydown: (e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            closeJob();
          }
        },
      },
      title,
      desc,
      h(
        'div',
        { 'data-part': 'job-form-actions' },
        h('button', { class: 'ez-btn', type: 'button', onclick: closeJob }, t('common.cancel')),
        create,
      ),
    );
    jobForms.set(a.id, form);
    return form;
  }
  function renderAgents() {
    const busy = agents.filter((a) => a.status === 'working').length;
    summary.textContent = agents.length ? t('agents.summary', { n: agents.length, busy }) : '';
    if (!loaded) return; // "no agents yet" is only true once the daemon has said so
    if (!agents.length) {
      agentsBox.replaceChildren(emptyState(t('agents.emptyTitle'), t('agents.empty'), 'agents'));
      return;
    }
    keepFocus(agentsBox, 'data-agent', drawAgents);
  }
  function drawAgents() {
    agentsBox.replaceChildren(
      ...agents.map((a) => {
        const p = profileOf(a.profileId);
        const form = jobFor === a.id ? jobForm(a) : null;
        const mine = jobs.filter((j) => j.agentId === a.id && j.status !== 'review').slice(0, 5);
        /**
         * @param {string} part
         * @param {IconName} ic
         * @param {string} label
         * @param {() => void} onclick
         */
        const iconBtn = (part, ic, label, onclick) =>
          h(
            'button',
            {
              class: 'ez-btn',
              'data-variant': 'ghost',
              'data-size': 'icon',
              type: 'button',
              'data-part': part,
              title: label,
              'aria-label': `${label}: ${a.name}`,
              onclick,
            },
            icon(ic),
          );
        return h(
          'article',
          { 'data-part': 'agent', 'data-agent': a.id, 'data-status': a.status },
          h(
            'div',
            { 'data-part': 'agent-head' },
            h(
              'div',
              { 'data-part': 'agent-title' },
              h('strong', { 'data-part': 'agent-name-text' }, a.name),
              badge(t(`agents.status.${a.status}`), AGENT_TONE[a.status], 'agent-status'),
              a.role ? h('span', { 'data-part': 'agent-role-text' }, a.role) : null,
            ),
            h(
              'div',
              { 'data-part': 'row-actions' },
              h(
                'button',
                {
                  class: 'ez-btn',
                  type: 'button',
                  'data-part': 'agent-job-new',
                  'aria-expanded': String(jobFor === a.id),
                  onclick: () => {
                    if (jobFor === a.id) {
                      jobFor = null;
                      jobForms.delete(a.id);
                      renderAgents();
                      return;
                    }
                    jobFor = a.id;
                    renderAgents();
                    jobForms.get(a.id)?.querySelector('input')?.focus();
                  },
                },
                icon('plus'),
                t('agents.jobs.give'),
              ),
              iconBtn('agent-pause', a.paused ? 'play' : 'pause', a.paused ? t('agents.resume') : t('agents.pause'), () =>
                act(() => client.request('agents.update', { id: a.id, paused: !a.paused })),
              ),
              iconBtn('agent-edit', 'edit', t('agents.edit'), () => openForm(a)),
            ),
          ),
          h(
            'div',
            { 'data-part': 'agent-tags' },
            p
              ? h(
                  'span',
                  { 'data-part': 'agent-profile-text' },
                  h('span', { class: 'ez-dot', style: { background: profileColorVar(p.color) } }),
                  p.label,
                )
              : badge(a.profileId, 'danger'),
            a.model ? h('code', { 'data-part': 'agent-model-text' }, a.model) : null,
            h('span', { 'data-part': 'agent-mode-text' }, t(`agents.modes.${a.permissionMode ?? 'accept-edits'}`)),
            a.cwd ? h('code', { 'data-part': 'agent-cwd-text', title: a.cwd }, a.cwd) : null,
          ),
          a.instructions ? h('p', { 'data-part': 'agent-brief', title: a.instructions }, a.instructions) : null,
          form,
          mine.length ? h('ul', { 'data-part': 'job-items' }, ...mine.map(jobRow)) : null,
        );
      }),
    );
  }

  /** @param {AgentJob} j */
  function jobRow(j) {
    return h(
      'li',
      { 'data-part': 'job-item', 'data-job': j.id, 'data-status': j.status },
      badge(t(`agents.jobs.status.${j.status}`), JOB_TONE[j.status]),
      h('span', { 'data-part': 'job-title-text' }, j.title),
      j.status === 'error' && j.result ? h('span', { class: 'ez-faint', 'data-part': 'job-error-text' }, clip(j.result, 140)) : null,
      h(
        'span',
        { 'data-part': 'job-tools' },
        sessionLink(j),
        j.status === 'error'
          ? h(
              'button',
              {
                class: 'ez-btn',
                'data-variant': 'ghost',
                type: 'button',
                'data-part': 'job-retry',
                onclick: () => act(() => client.request('agents.jobRetry', { id: j.id })),
              },
              t('agents.jobs.retry'),
            )
          : null,
        j.status !== 'running'
          ? h(
              'button',
              {
                class: 'ez-btn',
                'data-variant': 'ghost',
                'data-size': 'icon',
                type: 'button',
                'data-part': 'job-delete',
                title: t('agents.jobs.delete'),
                'aria-label': `${t('agents.jobs.delete')}: ${j.title}`,
                onclick: () => act(() => client.request('agents.jobDelete', { id: j.id })),
              },
              icon('x'),
            )
          : null,
      ),
    );
  }

  /** @param {Agent | null} a null makes a new one */
  function openForm(a) {
    err.textContent = '';
    /** @param {string} k */
    const id = (k) => `ag-${k}`;
    const name = h('input', {
      class: 'ez-input',
      id: id('name'),
      'data-part': 'agent-name',
      value: a?.name ?? '',
      required: true,
      maxlength: 100,
      placeholder: t('agents.f.namePlaceholder'),
    });
    const role = h('input', {
      class: 'ez-input',
      id: id('role'),
      'data-part': 'agent-role',
      value: a?.role ?? '',
      maxlength: 100,
      placeholder: t('agents.f.rolePlaceholder'),
    });
    const instructions = h(
      'textarea',
      {
        class: 'ez-textarea',
        id: id('instructions'),
        'data-part': 'agent-instructions',
        rows: 7,
        placeholder: t('agents.f.instructionsPlaceholder'),
      },
      a?.instructions ?? '',
    );
    const run = runFields(ctx, {
      profileId: a?.profileId,
      model: a?.model ?? '',
      profilePart: 'agent-profile',
      modelPart: 'agent-model',
      idPrefix: 'ag',
    });
    const cwd = h('input', {
      class: 'ez-input',
      id: id('cwd'),
      'data-part': 'agent-cwd',
      value: a?.cwd ?? '',
      placeholder: '~/Projects/…',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    const mode = selectField({
      id: id('mode'),
      'data-part': 'agent-mode',
      options: AGENT_MODES.map((m) => ({ value: m, label: t(`agents.modes.${m}`) })),
    });
    mode.value = a?.permissionMode ?? 'accept-edits';
    const ferr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'agent-form-error' });
    const save = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': 'agent-save' },
      t(a ? 'common.save' : 'agents.create'),
    );
    const del = a
      ? h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'danger',
            type: 'button',
            'data-part': 'agent-delete',
            onclick: async () => {
              if (
                !(await confirmDialog({
                  title: t('agents.deleteTitle'),
                  message: t('agents.confirmDelete', { name: a.name }),
                  confirmLabel: t('agents.delete'),
                  danger: true,
                }))
              )
                return;
              try {
                await client.request('agents.delete', { id: a.id });
                sheet.close();
                await reload();
              } catch (e) {
                ferr.textContent = errText(e);
              }
            },
          },
          t('agents.delete'),
        )
      : null;
    let guard = () => false;
    const sheet = openSheet({
      title: a ? t('agents.editTitle') : t('agents.newTitle'),
      part: 'agent',
      formPart: 'agent-form',
      guard: () => guard(),
      body: [
        fieldRow(field(t('agents.f.name'), name), field(t('agents.f.role'), role)),
        field(t('agents.f.instructions'), instructions, { hint: t('agents.f.instructionsHint') }),
        fieldRow(field(t('agents.f.profile'), run.profile), field(t('agents.f.model'), run.model)),
        field(t('agents.f.permissionMode'), mode, { hint: t('agents.f.modeNote') }),
        field(t('agents.f.cwd'), cwd),
        ferr,
      ],
      foot: [
        del,
        spacer(),
        h('button', { class: 'ez-btn', type: 'button', 'data-part': 'agent-cancel', onclick: () => sheet.close() }, t('common.cancel')),
        save,
      ],
      // the list is redrawn while the sheet is open, which replaces the button that opened it
      onClose: () => (a ? controlIn(agentsBox, 'data-agent', a.id, 'agent-edit') : null)?.focus(),
      onSubmit: async () => {
        ferr.textContent = '';
        const body = {
          name: name.value.trim(),
          role: role.value.trim(),
          instructions: instructions.value,
          ...run.value(),
          cwd: cwd.value.trim(),
          permissionMode: mode.value,
        };
        save.disabled = true;
        try {
          if (a) await client.request('agents.update', { id: a.id, ...body });
          else await client.request('agents.create', body);
          sheet.close();
          await reload();
        } catch (er) {
          save.disabled = false;
          ferr.textContent = errText(er);
        }
      },
    });
    guard = dirtyGuard(sheet.body, () => run.picked());
  }

  let pending = 0,
    loads = 0;
  async function reload() {
    const mine = ++loads;
    try {
      const [nextAgents, nextJobs] = await Promise.all([client.request('agents.list'), client.request('agents.jobs', {})]);
      if (!alive || mine !== loads) return; // an older answer must not overwrite a newer one
      agents = nextAgents;
      jobs = nextJobs;
      loaded = true;
      if (loadFailed) err.textContent = '';
      loadFailed = false;
      renderReview();
      renderAgents();
    } catch (e) {
      if (!alive || mine !== loads) return;
      fail(e);
      loadFailed = true;
      if (!loaded) agentsBox.replaceChildren();
    }
  }
  const soon = () => {
    clearTimeout(pending);
    pending = setTimeout(reload, 80);
  };
  reload();
  const events = /** @type {const} */ (['agent.updated', 'agent.deleted', 'agent.job', 'agent.jobDeleted', 'reconnected']);
  const offs = events.map((ev) => client.on(ev, soon));
  return () => {
    alive = false;
    clearTimeout(pending);
    for (const off of offs) off();
  };
}
