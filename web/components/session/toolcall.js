// Tool-call cards and approval cards.
import { h, icon, t } from '../../core/ui.js';
import { renderMarkdown } from './markdown.js';
import { imageEl } from './message.js';
import { errMsg } from './util.js';

const FILE_TOOLS = new Set(['Edit', 'Write', 'Read', 'MultiEdit', 'NotebookEdit']);

/**
 * Cuts the middle out of a long label; a trailing "…" would read like the "any arguments" of a program rule.
 * @param {string} text
 * @param {number} max
 */
const clip = (text, max) => {
  const one = text.replace(/\s+/g, ' ').trim();
  if (one.length <= max) return one;
  const tail = Math.floor(max / 3);
  return `${one.slice(0, max - tail).trimEnd()} […] ${one.slice(-tail).trimStart()}`;
};

/**
 * The text of the lasting answer, worded from what the daemon would remember; null when it would remember nothing.
 * @param {string} tool
 * @param {ApprovalRule | null | undefined} remember
 * @param {unknown} [input]
 * @returns {string | null}
 */
export function lastingLabel(tool, remember, input) {
  if (!remember) return null;
  const label = clip(remember.label, 120);
  switch (remember.kind) {
    case 'command': {
      // a command that names its folder (Codex) is remembered for that folder only
      const folder = fieldsOf(input).cwd;
      return typeof folder === 'string' && folder
        ? t('session.approval.alwaysCommandIn', { command: label, folder })
        : t('session.approval.alwaysCommand', { command: label });
    }
    case 'program':
      return remember.folder
        ? t('session.approval.alwaysProgramIn', { program: label, folder: remember.folder })
        : t('session.approval.alwaysProgram', { program: label });
    case 'path':
      return t('session.approval.alwaysPath', { tool, path: label });
    case 'origin':
      return t('session.approval.alwaysSite', { site: label });
    default:
      return t('session.approval.always', { tool: label });
  }
}
const MAX_OUT = 50000;

/**
 * `{}` when the input is not an object.
 * @param {unknown} input
 * @returns {Record<string, unknown>}
 */
const fieldsOf = (input) => (input && typeof input === 'object' ? /** @type {Record<string, unknown>} */ (input) : {});

const COMPUTER = 'mcp__computer__';
const IMAGES = 'mcp__images__';
/** @param {string} name */
const computerAction = (name) => (name.startsWith(COMPUTER) ? name.slice(COMPUTER.length) : null);

/**
 * A computer action as its arguments read: `412, 230`, `cmd+space`, the text it types.
 * @param {Record<string, unknown>} f
 * @returns {string}
 */
function computerPreview(f) {
  /** @type {(x: unknown, y: unknown) => string} */
  const at = (x, y) => (x === undefined ? '' : `${x}, ${y}`);
  if (typeof f.keys === 'string') return f.keys;
  if (typeof f.text === 'string') return f.text.length > 300 ? `${f.text.slice(0, 300)}…` : f.text;
  if (f.from_x !== undefined) return `${at(f.from_x, f.from_y)} → ${at(f.to_x, f.to_y)}`;
  if (typeof f.direction === 'string') return `${f.direction} ${f.amount ?? 3}, ${at(f.x, f.y)}`;
  if (f.seconds !== undefined) return `${f.seconds} s`;
  const mods = typeof f.modifiers === 'string' && f.modifiers ? ` ${f.modifiers}` : '';
  return `${at(f.x, f.y)}${mods}`;
}

/**
 * The name a tool call shows: a computer action or a picture in words, anything else as the engine calls it.
 * @param {string} name
 */
export function toolName(name) {
  if (name.startsWith(IMAGES)) return t(`images.tools.${name.slice(IMAGES.length)}`);
  const action = computerAction(name);
  return action ? t(`computer.tools.${action}`) : name;
}

/**
 * One line that says what a tool call does.
 * @param {string} name
 * @param {unknown} input
 * @returns {string}
 */
export function toolPreview(name, input) {
  const fields = fieldsOf(input);
  if (computerAction(name)) return computerPreview(fields);
  if (name === 'Bash' && typeof fields.command === 'string') return fields.command;
  if (FILE_TOOLS.has(name)) {
    const p = fields.file_path ?? fields.path ?? fields.notebook_path;
    if (typeof p === 'string') return p;
  }
  // the field a person would read first, before falling back to the raw input
  for (const k of ['description', 'pattern', 'query', 'url', 'prompt', 'skill', 'subject', 'name']) {
    const v = fields[k];
    if (typeof v === 'string' && v.trim()) return v.length > 300 ? `${v.slice(0, 300)}…` : v;
  }
  if (input && typeof input === 'object' && !Object.keys(input).length) return '';
  let s = '';
  try {
    s = JSON.stringify(input ?? {});
  } catch {
    s = String(input);
  }
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

/**
 * @param {string} name
 * @param {unknown} input
 * @returns {string}
 */
function fullInput(name, input) {
  const { command } = fieldsOf(input);
  if (name === 'Bash' && typeof command === 'string') return command;
  try {
    return JSON.stringify(input ?? {}, null, 2);
  } catch {
    return String(input);
  }
}

/** The session tools that put a message into another session: their card names that session and shows the message. */
/** @type {Record<string, string>} */
const SENDING_TOOLS = { mcp__ezai__send_to_session: 'session.approval.sendTo', mcp__ezai__ask_session: 'session.approval.ask' };

const OWN_UI = new Set(['AskUserQuestion', 'ExitPlanMode']); // shown as their own card, not as a raw tool row
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
const MAX_DIFF = 240;

/**
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * @param {Record<string, unknown>} edit
 * @returns {[before: string, after: string]}
 */
const editPair = (edit) => [String(edit.old_string ?? ''), String(edit.new_string ?? '')];

/**
 * Null when the input is not an edit.
 * @param {string} name
 * @param {unknown} input
 * @returns {HTMLDivElement | null}
 */
function diffView(name, input) {
  if (!EDIT_TOOLS.has(name) || !input || typeof input !== 'object') return null;
  const fields = fieldsOf(input);
  /** @type {[before: string, after: string][]} */
  const pairs =
    name === 'Write'
      ? [['', String(fields.content ?? '')]]
      : name === 'MultiEdit'
        ? Array.isArray(fields.edits)
          ? fields.edits.filter(isRecord).map(editPair)
          : []
        : [editPair(fields)];
  if (!pairs.length) return null;
  /** @type {[kind: 'gap' | 'del' | 'add', line: string][]} */
  const rows = [];
  pairs.forEach(([a, b], i) => {
    if (i) rows.push(['gap', '···']);
    if (a) for (const l of a.split('\n')) rows.push(['del', l]);
    if (b) for (const l of b.split('\n')) rows.push(['add', l]);
  });
  const shown = rows.slice(0, MAX_DIFF);
  const pre = h(
    'pre',
    { 'data-part': 'diff-body' },
    shown.map(([k, l]) => h('span', { 'data-kind': k }, `${k === 'add' ? '+' : k === 'del' ? '-' : ' '} ${l}\n`)),
  );
  const more = rows.length > MAX_DIFF ? h('p', { class: 'ez-faint', 'data-part': 'diff-more' }, `… ${rows.length - MAX_DIFF}`) : null;
  const file = fields.file_path ?? fields.path;
  return h('div', { 'data-part': 'diff' }, typeof file === 'string' ? h('code', { 'data-part': 'diff-file' }, file) : null, pre, more);
}

/**
 * A task in the input of TodoWrite.
 * @typedef {{ content?: string, status?: string, activeForm?: string }} TodoItem
 */

/** @param {unknown} v */
const optString = (v) => (typeof v === 'string' ? v : undefined);

/**
 * Null when the input is not a list of tasks; the call then shows as any other tool.
 * @param {unknown} input
 * @returns {TodoItem[] | null}
 */
export function todoItems(input) {
  const { todos } = fieldsOf(input);
  if (!Array.isArray(todos) || !todos.every(isRecord)) return null;
  return todos.map((x) => ({ content: optString(x.content), status: optString(x.status), activeForm: optString(x.activeForm) }));
}

/** @param {TodoItem[]} todos */
function todoView(todos) {
  const done = todos.filter((x) => x.status === 'completed').length;
  return h(
    'div',
    { 'data-part': 'todo' },
    h(
      'div',
      { 'data-part': 'todo-head' },
      h('strong', {}, t('session.todo.title')),
      h('span', {}, t('session.todo.count', { done, total: todos.length })),
    ),
    h(
      'ul',
      { 'data-part': 'todo-list' },
      todos.map((x) =>
        h(
          'li',
          { 'data-status': x.status ?? 'pending' },
          h(
            'span',
            { 'data-part': 'todo-mark', 'aria-hidden': 'true' },
            x.status === 'completed' ? icon('check') : x.status === 'in_progress' ? h('span', { class: 'ez-spin' }) : null,
          ),
          h('span', {}, x.status === 'in_progress' && x.activeForm ? x.activeForm : x.content),
        ),
      ),
    ),
  );
}

/** @param {string} name */
function toolIcon(name) {
  if (name === 'Bash') return icon('terminal');
  if (FILE_TOOLS.has(name)) return icon('file');
  if (computerAction(name)) return icon('monitor');
  if (name.startsWith(IMAGES)) return icon('image');
  return icon('cpu');
}

/**
 * `addStep` and `setResult` fill the card in as the call goes on.
 * @typedef {ReturnType<typeof createToolCard>} ToolCard
 */

/**
 * @param {MessagePartOf<'tool_use'>} part
 * @param {object} [o]
 * @param {(ref: string) => Promise<string>} [o.output] the whole of an output that came cut short
 * @param {() => void} [o.onSteps] the list of the subagent's steps is opened
 */
export function createToolCard(part, { output, onSteps } = {}) {
  const preview = toolPreview(part.name, part.input);
  const fields = fieldsOf(part.input);
  const filePath = fields.file_path ?? fields.path;
  const isFile = FILE_TOOLS.has(part.name) && typeof filePath === 'string';
  const diff = diffView(part.name, part.input);
  const todos = part.name === 'TodoWrite' ? todoItems(part.input) : null;
  const todo = todos ? todoView(todos) : null;
  // the row already shows a short command or a file path, so the input is repeated only when there is more to it
  const full = fullInput(part.name, part.input);
  const plain = (part.name === 'Bash' || isFile) && !full.includes('\n') && full.length <= 96;
  const inputEl = diff
    ? h('div', { 'data-part': 'tool-input' }, diff)
    : todo || (isFile && part.name === 'Read') || (part.name === 'Bash' && plain)
      ? null
      : h('div', { 'data-part': 'tool-input' }, h('span', { 'data-part': 'tool-label' }, t('session.tool.input')), h('pre', {}, full));
  const slot = h('div', { 'data-part': 'tool-output-slot' });
  const body = h('div', { 'data-part': 'tool-body', hidden: !diff }, inputEl, slot);
  /** Gets the rest of an output that came cut short, once somebody looks. @type {(() => void) | null} */
  let fetchRest = null;
  const state = h('span', { 'data-part': 'tool-state' }, h('span', { class: 'ez-spin' }));
  const toggle = h(
    'button',
    {
      type: 'button',
      'data-part': 'tool-toggle',
      'aria-expanded': String(!!diff),
      'aria-label': t('session.tool.details'),
      title: t('session.tool.details'),
      onclick: () => setOpen(!!body.hidden),
    },
    icon('chevronDown'),
  );
  /** @param {boolean} v */
  const setOpen = (v) => {
    if (v) fetchRest?.();
    body.hidden = !v;
    toggle.setAttribute('aria-expanded', String(v));
  };
  const sync = () => {
    toggle.hidden = !inputEl && !slot.childNodes.length;
  };
  const head = h(
    'div',
    {
      'data-part': 'tool-head',
      onclick: (e) => {
        const inControl = e.target instanceof Element && e.target.closest('button, [data-file]');
        if (!toggle.hidden && !inControl && !String(getSelection()).length) setOpen(!!body.hidden);
      },
    },
    toolIcon(part.name),
    h('strong', { 'data-part': 'tool-name', title: part.name }, toolName(part.name)),
    h(
      'code',
      {
        'data-part': 'tool-preview',
        title: preview,
        ...(isFile ? { 'data-file': filePath, role: 'link', tabindex: '0' } : {}),
      },
      preview.split('\n')[0],
    ),
    state,
    toggle,
  );
  const el = todo
    ? h(
        'div',
        { 'data-part': 'tool-call', 'data-state': 'pending', 'data-tool': part.name, 'data-sub': part.parentToolUseId ? 'true' : null },
        todo,
        slot,
      )
    : h(
        'div',
        {
          'data-part': 'tool-call',
          'data-state': 'pending',
          hidden: OWN_UI.has(part.name) ? true : null,
          'data-tool': part.name,
          'data-sub': part.parentToolUseId ? 'true' : null,
        },
        head,
        body,
      );
  sync();
  /** Made on the first step. @type {{ list: HTMLDivElement, count: HTMLSpanElement, details: HTMLDetailsElement } | null} */
  let steps = null;
  let n = 0;
  const countStep = () => {
    if (!steps) {
      const count = h('span', { class: 'ez-faint', 'data-part': 'subagent-count' });
      const list = h('div', { 'data-part': 'subagent-list' });
      const details = h(
        'details',
        {
          'data-part': 'subagent-steps',
          ontoggle: () => {
            if (details.open) onSteps?.();
          },
        },
        h('summary', {}, t('session.subagent.steps'), ' ', count),
        list,
      );
      steps = { count, list, details };
      el.insertBefore(details, todo ? slot : body);
    }
    n += 1;
    steps.count.textContent = `(${n})`;
    return steps;
  };
  return {
    el,
    stepsOpen: () => steps?.details.open ?? false,
    /** A step that is not drawn while the list is closed. */
    countStep: () => void countStep(),
    /**
     * A step of the subagent this tool started: a child tool card or a text line.
     * @param {Node} node
     * @param {boolean} [counted] it was counted before
     */
    addStep(node, counted = false) {
      (counted && steps ? steps : countStep()).list.append(node);
    },
    /** @param {MessagePartOf<'tool_result'>} res */
    setResult(res) {
      if (todo && !res.isError) {
        el.dataset.state = 'done';
        return;
      } // the list is the result
      const clip = (/** @type {string} */ x) => (x.length > MAX_OUT ? `${x.slice(0, MAX_OUT)}\n…` : x);
      const { cut } = res;
      const clipped = cut ? `${res.content}\n…` : clip(String(res.content ?? ''));
      const err = !!res.isError;
      el.dataset.state = err ? 'error' : 'done';
      state.replaceChildren(...(err ? [t('session.tool.error')] : []));
      const pre = h('pre', {}, clipped || t('session.tool.empty'));
      const d = h(
        'div',
        { 'data-part': 'tool-output', 'data-error': err ? 'true' : null },
        h('span', { 'data-part': 'tool-label' }, err ? t('session.tool.error') : t('session.tool.output')),
        pre,
      );
      fetchRest =
        cut && output
          ? () => {
              fetchRest = null;
              output(cut.ref)
                .then((all) => {
                  pre.textContent = clip(all);
                })
                .catch(() => {
                  // the start is on screen; opening it again asks again
                  fetchRest = again;
                });
            }
          : null;
      const again = fetchRest;
      const imgs = res.images?.length ? h('div', { 'data-part': 'message-images' }, res.images.map(imageEl)) : null;
      slot.replaceChildren(...(imgs ? (clipped ? [imgs, d] : [imgs]) : [d]));
      sync();
      if (!body.hidden) fetchRest?.();
      if (err || imgs) setOpen(true);
    },
  };
}

/**
 * How the user answers an approval; 'answers' comes with `extra.updatedInput` (AskUserQuestion).
 * @typedef {'allow' | 'always' | 'deny' | 'plan-auto' | 'plan-ask' | 'answers'} ApprovalKind
 * @typedef {{ updatedInput: Record<string, unknown> }} ApprovalExtra
 */
/**
 * How an approval card ended; 'resolved' when the session went on without an answer in this card.
 * @typedef {'allowed' | 'always' | 'denied' | 'resolved'} ApprovalOutcome
 */
/**
 * A question in the input of AskUserQuestion.
 * @typedef {{ question: string, header?: string, multiSelect?: boolean, options?: { label: string, description?: string }[] }} AskQuestion
 */
/** @typedef {ReturnType<typeof createApprovalCard>} ApprovalCard */

/**
 * Null when the input is not a list of questions; the approval then shows as any other tool call.
 * @param {unknown} input
 * @returns {AskQuestion[] | null}
 */
export function askQuestions(input) {
  const { questions } = fieldsOf(input);
  if (!Array.isArray(questions)) return null;
  /** @type {AskQuestion[]} */
  const list = [];
  for (const q of questions) {
    if (!isRecord(q) || typeof q.question !== 'string') return null;
    /** @type {NonNullable<AskQuestion['options']>} */
    const options = [];
    for (const o of Array.isArray(q.options) ? q.options : []) {
      if (!isRecord(o) || typeof o.label !== 'string') return null;
      options.push({ label: o.label, description: optString(o.description) });
    }
    list.push({ question: q.question, header: optString(q.header), multiSelect: !!q.multiSelect, options });
  }
  return list;
}

/**
 * A rejected `onAnswer` re-enables the card. `remember` and `url` come from the daemon (see PendingApproval).
 * @param {{ tool: string, input: unknown, remember?: ApprovalRule | null, url?: string, onAnswer: (kind: ApprovalKind, extra?: ApprovalExtra) => Promise<unknown> }} options
 */
export function createApprovalCard({ tool, input, remember, url, onAnswer }) {
  const status = h('span', { 'data-part': 'approval-status', 'data-tone': 'warning', role: 'status' }, t('session.approval.waiting'));
  const errEl = h('p', { class: 'ez-error', role: 'alert', hidden: true });
  /**
   * @param {ApprovalKind} kind
   * @param {string | null} variant
   * @param {string} label
   */
  const mk = (kind, variant, label) =>
    h('button', { type: 'button', class: 'ez-btn', 'data-variant': variant, 'data-action': kind, onclick: () => answer(kind) }, label);
  /** @type {HTMLElement} */
  let body;
  /** @type {HTMLButtonElement[] | undefined} */
  let btns;
  let titleText = tool;
  const lasting = lastingLabel(tool, remember, input);
  const fields = fieldsOf(input);
  const questions = tool === 'AskUserQuestion' ? askQuestions(input) : null;
  const plan = tool === 'ExitPlanMode' && typeof fields.plan === 'string' ? fields.plan : null;
  if (plan) {
    titleText = t('session.plan.title');
    body = renderMarkdown(h('div', { 'data-part': 'plan-body' }), plan);
    btns = [
      mk('deny', 'ghost', t('session.plan.reject')),
      mk('plan-ask', null, t('session.plan.approveAsk')),
      mk('plan-auto', 'primary', t('session.plan.approveAuto')),
    ];
  } else if (questions) {
    titleText = t('session.ask.title');
    const asked = questions.map((q) => ({
      q,
      picks: /** @type {Set<string>} */ (new Set()),
      other: h('input', {
        type: 'text',
        'data-part': 'ask-other',
        placeholder: t('session.ask.other'),
        'aria-label': t('session.ask.other'),
      }),
    }));
    body = h(
      'div',
      { 'data-part': 'ask' },
      asked.map(({ q, picks, other }) =>
        h(
          'fieldset',
          { 'data-part': 'ask-q' },
          h('legend', {}, q.header ? h('span', { 'data-part': 'ask-tag' }, q.header) : null, h('span', {}, q.question)),
          h(
            'div',
            { 'data-part': 'ask-options', role: 'group' },
            (q.options ?? []).map((o) => {
              const b = h(
                'button',
                {
                  type: 'button',
                  'data-part': 'ask-option',
                  'data-multi': q.multiSelect ? 'true' : null,
                  'aria-pressed': 'false',
                  onclick: () => {
                    if (picks.has(o.label)) picks.delete(o.label);
                    else {
                      if (!q.multiSelect) {
                        picks.clear();
                        b.parentNode?.querySelectorAll('[aria-pressed]').forEach((x) => {
                          x.setAttribute('aria-pressed', 'false');
                        });
                      }
                      picks.add(o.label);
                    }
                    b.setAttribute('aria-pressed', String(picks.has(o.label)));
                  },
                },
                h('span', { 'data-part': 'ask-mark', 'aria-hidden': 'true' }),
                h(
                  'span',
                  { 'data-part': 'ask-text' },
                  h('strong', {}, o.label),
                  o.description ? h('span', { 'data-part': 'ask-desc' }, o.description) : null,
                ),
              );
              return b;
            }),
          ),
          other,
        ),
      ),
    );
    const collect = () => {
      /** @type {Record<string, string>} */
      const answers = {};
      for (const { q, picks, other } of asked) {
        const parts = [...picks];
        const o = other.value.trim();
        if (o) parts.push(o);
        if (parts.length) answers[q.question] = parts.join(', ');
      }
      return Object.keys(answers).length === questions.length ? { updatedInput: { ...fields, answers } } : null;
    };
    btns = [
      h(
        'button',
        {
          type: 'button',
          class: 'ez-btn',
          'data-variant': 'primary',
          'data-action': 'answers',
          onclick: () => {
            const x = collect();
            if (!x) {
              errEl.hidden = false;
              errEl.textContent = t('session.ask.incomplete');
              return;
            }
            answer('answers', x);
          },
        },
        t('session.ask.submit'),
      ),
      mk('deny', 'ghost', t('session.ask.cancel')),
    ].reverse();
  } else if (SENDING_TOOLS[tool] && typeof fields.message === 'string') {
    titleText = t(SENDING_TOOLS[tool], { title: typeof fields.session === 'string' ? fields.session : '' });
    body = h('pre', { 'data-part': 'approval-input' }, fields.message);
  } else if (computerAction(tool)) {
    titleText = toolName(tool);
    body = h('pre', { 'data-part': 'approval-input' }, toolPreview(tool, input) || fullInput(tool, input));
  } else if (tool === 'mcp__browser__navigate' || tool === 'mcp__browser__new_tab') {
    titleText = tool === 'mcp__browser__navigate' ? t('session.approval.browserNavigate') : t('session.approval.browserNewTab');
    body = h('pre', { 'data-part': 'approval-input' }, url ?? fullInput(tool, input));
  } else {
    body = diffView(tool, input) ?? h('pre', { 'data-part': 'approval-input' }, fullInput(tool, input));
  }
  // the lasting answer is offered only when the daemon would remember something, in its words
  btns ??= [
    mk('deny', 'ghost', t('session.approval.deny')),
    lasting ? mk('always', null, lasting) : null,
    mk('allow', 'primary', t('session.approval.allow')),
  ].filter((b) => b !== null);
  const el = h(
    'div',
    {
      'data-part': 'approval',
      'data-state': 'waiting',
      'data-tool': tool,
      role: 'group',
      'aria-label': t('session.approval.title', { tool: titleText }),
    },
    h('div', { 'data-part': 'approval-head' }, icon('pauseCircle'), h('strong', {}, titleText), status),
    body,
    h('div', { 'data-part': 'approval-actions' }, btns),
    errEl,
  );
  let done = false;
  /** @param {boolean} v */
  const setDisabled = (v) =>
    /** @type {NodeListOf<HTMLButtonElement | HTMLInputElement>} */ (el.querySelectorAll('button, input')).forEach((b) => {
      b.disabled = v;
    });
  /**
   * @param {ApprovalKind} kind
   * @param {ApprovalExtra} [extra]
   */
  async function answer(kind, extra) {
    if (done) return;
    setDisabled(true);
    errEl.hidden = true;
    try {
      await onAnswer(kind, extra);
      finish(kind === 'deny' ? 'denied' : kind === 'always' ? 'always' : 'allowed');
    } catch (e) {
      // settled meanwhile, so there is nothing left to answer
      if (done) return;
      setDisabled(false);
      errEl.hidden = false;
      errEl.textContent = errMsg(e);
    }
  }
  /** @param {ApprovalOutcome} kind */
  function finish(kind) {
    done = true;
    setDisabled(true);
    el.dataset.state = kind;
    status.dataset.tone = kind === 'denied' ? 'danger' : kind === 'resolved' ? 'accent' : 'success';
    status.textContent = kind === 'always' && lasting ? lasting : t(`session.approval.${kind}`, { tool });
  }
  return {
    el,
    resolved: () => done,
    /** Settles the card unless the user already answered. @param {ApprovalOutcome} [k] */
    finish: (k = 'resolved') => {
      if (!done) finish(k);
    },
  };
}
