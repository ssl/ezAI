// Session view (route /s/:id): builds the parts in ./session/ and wires them together.

import { closeAllDialogs, openMenu } from '../core/dialogs.js';
import { blocksFor } from '../core/memory.js';
import { sameHistory, sessionCache } from '../core/session-cache.js';
import { h, t } from '../core/ui.js';
import { takeUndone } from '../core/undone.js';
import { accountChip, paintAccountChip } from './account-chip.js';
import { modelLabel } from './model-picker.js';
import { createAccountSwitch } from './session/account-switch.js';
import { createSessionActions } from './session/actions.js';
import { createBuiltinCommands } from './session/builtin-commands.js';
import { createComposer } from './session/composer.js';
import { createEventFeed } from './session/event-feed.js';
import { createFileLinks } from './session/file-links.js';
import { headerNodes, usageText } from './session/header.js';
import { limitBanner } from './session/limit-banner.js';
import { noteRow } from './session/message.js';
import { createOlderPages, FIRST, windowParams } from './session/older-pages.js';
import { createRunSettings } from './session/run-settings.js';
import { createScrollFollow } from './session/scroll-follow.js';
import { createSendQueue } from './session/send-queue.js';
import { createSender } from './session/sender.js';
import { createSessionData } from './session/session-data.js';
import { createSidePane } from './session/side-pane.js';
import { createTasksBar } from './session/tasks-bar.js';
import { createTranscript } from './session/transcript.js';
import { errMsg } from './session/util.js';
import { createWorkingRow } from './session/working-row.js';

/**
 * @param {Record<string, string>} params
 * @param {HTMLElement} outlet
 * @param {ViewContext} ctx
 * @returns {() => void}
 */
export function sessionView(params, outlet, ctx) {
  const id = params.id ?? ''; // the route always carries it
  const { client, state, store } = ctx;
  const data = createSessionData(
    () => state.get().profiles ?? [],
    () => state.get().prompts,
  );
  let disposed = false;
  let loadSeq = 0;
  /** Whether the session has been drawn once. */
  let loaded = false;

  // parts
  const messages = h('div', {
    'data-part': 'messages',
    role: 'log',
    'aria-live': 'polite',
    'aria-relevant': 'additions text',
    'aria-label': t('session.messages'),
  });
  const scroll = createScrollFollow(messages);
  const working = createWorkingRow(messages, () => scroll.toBottom());
  /**
   * @template {HTMLElement} N
   * @param {N} node
   * @returns {N}
   */
  const append = (node) => {
    working.place(node);
    scroll.toBottom();
    return node;
  };
  /**
   * Without a tone the line is an error.
   * @param {string} text
   * @param {string} [tone]
   */
  const notice = (text, tone = 'error') => append(noteRow(text, tone));
  /**
   * While the daemon restarts for an update a lost connection is no error.
   * @param {unknown} e
   */
  const away = (e) => state.get().updating && /** @type {RequestError | null | undefined} */ (e)?.code === 'unavailable';
  /** @param {unknown} e */
  const fail = (e) => (away(e) ? notice(t('update.restarting'), 'info') : notice(errMsg(e)));

  const banner = h('div', { 'data-part': 'limit-banner-slot' });
  const usageEl = h('span', { 'data-part': 'session-usage', class: 'ez-faint ez-mono', title: t('session.usageLabel') });
  const sendQueue = createSendQueue({ onEmptied: () => composer.focus() });
  const tasks = createTasksBar({ stop: (taskId) => client.request('sessions.stopTask', { id, taskId }), onError: fail });
  // the parts below call each other, so they meet through these functions
  const composer = createComposer({
    onSend: (text, images, files) => sender.send(text, images, files),
    onStop: () => sender.interrupt(),
    onModel: (anchor) => settings.modelMenu(anchor),
    onMode: (anchor) => settings.modeMenu(anchor),
    onEffort: (anchor) => settings.effortMenu(anchor),
    onCycleMode: () => settings.cycleMode(),
    getCommands: () => data.commands(),
    draftKey: id,
    client,
    searchFiles: (q) => (data.session?.cwd ? client.request('sessions.files', { id, q }).then((r) => r.files) : Promise.resolve([])),
  });
  const profileBtn = accountChip('profile-pill', (anchor) => {
    if (data.session) accountSwitch.openMenu(anchor);
  });
  ctx.setAccount(profileBtn);

  const root = h(
    'div',
    { 'data-part': 'session' },
    h('div', { 'data-part': 'messages-wrap' }, messages, scroll.jump),
    banner,
    tasks.el,
    sendQueue.el,
    composer.el,
  );
  const layout = h('div', { 'data-part': 'session-layout' }, root);
  outlet.append(layout);
  const sidePane = createSidePane({ client, sid: id, layout, onToggle: () => renderHeader() });
  ctx.setHeader(t('nav.session'));

  const files = createFileLinks({ client, messages, cwd: () => data.session?.cwd, show: (file) => sidePane.showFile(file), notice });
  const transcript = createTranscript({
    append,
    scroll: scroll.toBottom,
    canRewind: () => data.isClaude(),
    canUndo: () => data.canUndo(),
    onRewind: (messageId, anchor) => actions.rewind(messageId, anchor),
    onUndoNote: (noteId) => actions.undo(noteId),
    onToolInput: files.noteDirs,
    output: (ref) => client.request('sessions.output', { ref }).then((r) => r.content),
    onAnswer: async (aid, kind, extra) => {
      await client.request('sessions.approve', {
        id,
        aid,
        allow: kind !== 'deny',
        ...(kind === 'always' ? { remember: 'session' } : {}),
        ...(extra?.updatedInput ? { updatedInput: extra.updatedInput } : {}),
      });
      if (kind === 'plan-auto') update({ permissionMode: 'accept-edits' });
      else if (kind === 'plan-ask') update({ permissionMode: 'ask' });
    },
  });
  const olderPages = createOlderPages({ client, id, messages, transcript, keep: scroll.keep });
  const accountSwitch = createAccountSwitch({ client, id, data, append, notice, fail, onTransferred: applySession });
  const settings = createRunSettings({ data, store, loadModels, update });
  const actions = createSessionActions({
    client,
    id,
    data,
    tasks,
    fallbackAnchor: composer.el,
    notice,
    fail,
    update,
    interrupt: () => sender.interrupt(),
    startSwitch: accountSwitch.start,
    laterTurns: (messageId) => {
      const rows = [.../** @type {NodeListOf<HTMLElement>} */ (messages.querySelectorAll('[data-part="message"][data-id]'))];
      const at = rows.findIndex((row) => row.dataset.id === messageId);
      return at < 0 ? 0 : new Set(rows.slice(at + 1).flatMap((row) => (row.dataset.role === 'user' ? [row.dataset.id] : []))).size;
    },
    onUndone: (res) => {
      applySession(res.session);
      composer.restore(res.text, res.images);
    },
    autoCompactDefault: () => state.get().settings?.autoCompact ?? true,
    computerAllowed: () => state.get().computer?.enabled === true,
  });
  /** A message taken back from a toast while this view was open, or before it opened. */
  const takeBack = () => {
    const back = takeUndone(id);
    if (back) composer.restore(back.text, back.images);
  };
  const sender = createSender({
    client,
    id,
    data,
    transcript,
    queue: sendQueue,
    toBottom: scroll.toBottom,
    returnText: composer.putBack,
    runBuiltin: createBuiltinCommands({ data, composerEl: composer.el, settings, actions, notice }),
    apply: applySession,
    fail,
    isDisposed: () => disposed,
  });

  // rendering
  function renderHeader() {
    const session = data.session;
    if (!session) return;
    usageEl.textContent = usageText(data.usage);
    ctx.setHeader(
      session.title || t('nav.session'),
      ...headerNodes({
        session,
        goal: data.goal,
        memory: blocksFor(state.get().memory, session.profileId).length,
        usageEl,
        paneOpen: sidePane.isOpen(),
        onTogglePane: () => sidePane.toggle(),
        onActions: (anchor) => openMenu(anchor, actions.menuItems()),
        computerOn: !!session.computer && state.get().computer?.enabled === true,
        onComputerOff: () => update({ computer: false }),
      }),
    );
  }
  function renderComposer() {
    const session = data.session;
    if (!session) return;
    const profile = data.profileOf(session.profileId);
    paintAccountChip(profileBtn, profile, data.ownWindows(), {
      fallback: session.profileId,
      title: data.limitTitle(),
      label: t('session.pill.profile'),
      namePart: 'session-profile',
      model: session.model,
    });
    composer.update({
      session,
      profile,
      model: data.currentModel(),
      isRunning: data.running(),
      modelText: modelLabel(data.models, session.model),
    });
  }
  function renderBanner() {
    const session = data.session;
    if (session?.status !== 'limit_reached') {
      banner.replaceChildren();
      return;
    }
    const next = limitBanner({
      session,
      profileLabel: data.profileOf(session.profileId)?.label ?? session.profileId,
      others: data.transferTargets(),
      limits: data.limitMap(),
      onSwitch: accountSwitch.start,
    });
    // the banner is an alert: drawing the same one again would announce it again and drop the focus on its buttons
    const shown = banner.firstElementChild;
    if (shown?.outerHTML === next.outerHTML) return;
    const had = shown?.contains(document.activeElement) ? document.activeElement?.getAttribute('data-action') : null;
    banner.replaceChildren(next);
    if (had) /** @type {HTMLElement | null} */ (banner.querySelector(`[data-action="${had}"]`))?.focus();
  }
  /** @param {Session} next */
  function applySession(next) {
    // an answer to a request made before the view was left
    if (disposed) return;
    const wasRunning = data.session?.status === 'running';
    data.setSession(next);
    // the turn is over: what the agent wrote is on disk now
    if (wasRunning && next.status !== 'running') sidePane.refreshFiles();
    renderHeader();
    renderComposer();
    renderBanner();
    working.render(next.status === 'running');
    sender.flushQueue();
    if (next.status !== 'waiting_approval') transcript.settleApprovals();
  }
  /** @param {import('./session/run-settings.js').SessionPatch} patch */
  async function update(patch) {
    try {
      applySession(await client.request('sessions.update', { id, ...patch }));
    } catch (e) {
      if (!disposed) fail(e);
    }
  }

  // events from the daemon
  const feed = createEventFeed(client, id, {
    'session.updated': (e) => applySession(e.session),
    'session.delta': (e) => {
      if (working.tool()) working.setTool(null);
      working.setCompacting(false);
      transcript.delta(e);
    },
    'session.message': (e) => {
      working.setCompacting(false);
      transcript.message(e.message);
    },
    'session.compacting': () => working.setCompacting(true),
    'session.tool': (e) => {
      if (!e.part.parentToolUseId) working.setTool(e.part.type === 'tool_use' ? e.part.name : null);
      transcript.tool(e.part);
      sidePane.noteTool(e.part);
    },
    'session.approval': (e) => transcript.approval(e),
    'session.task': (e) => tasks.upsert(e.task),
    'session.process': (e) => tasks.setAlive(!!e.alive),
    'session.goal': (e) => {
      data.setGoal(e.goal);
      renderHeader();
    },
    'session.usage': (e) => {
      data.addUsage(e);
      usageEl.textContent = usageText(data.usage);
    },
    // taken back to an earlier message, or put back: drawn anew
    'session.history': () => load(),
    'session.error': (e) => {
      if (e.code !== 'limit_reached') notice(e.message || t('session.error.generic'));
      else if (data.session) applySession({ ...data.session, status: 'limit_reached' });
    },
  });

  // loading
  async function loadModels() {
    if (!data.session) return;
    try {
      data.setModels(await client.request('profiles.models', { id: data.session.profileId }));
    } catch {
      data.setModels([]);
    }
    if (data.session && !disposed) renderComposer();
  }
  async function loadLimits() {
    try {
      data.setLimits(await client.request('profiles.limits'));
    } catch {
      data.setLimits([]);
    }
    if (data.session && !disposed) {
      renderComposer();
      renderBanner();
    }
  }
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let commandsTimer;
  async function loadCommands() {
    if (disposed) return;
    try {
      data.setCustomCommands((await client.request('sessions.commands', { id })).commands);
      composer.commandsCame();
    } catch {
      data.setCustomCommands([]);
    }
  }
  /** @param {unknown} e */
  function showLoadError(e) {
    if (away(e)) {
      // the reconnect loads the session again
      messages.replaceChildren(
        h('div', { class: 'ez-empty', 'data-part': 'session-updating', role: 'status' }, h('p', {}, t('update.restarting'))),
      );
      return;
    }
    const text =
      /** @type {RequestError | null | undefined} */ (e)?.code === 'not_found'
        ? t('session.error.notFound')
        : `${t('session.error.load')} ${errMsg(e)}`;
    messages.replaceChildren(
      h(
        'div',
        { class: 'ez-empty', 'data-part': 'session-load-error' },
        h('p', { class: 'ez-error', role: 'alert' }, text),
        h('button', { type: 'button', class: 'ez-btn', onclick: load }, t('common.retry')),
      ),
    );
  }
  const cache = sessionCache(client);
  /** What is on screen, as it came. @type {SessionDetail | null} */
  let drawn = null;
  /** @param {SessionDetail} res */
  function draw(res) {
    const first = !loaded;
    loaded = true;
    drawn = res;
    // a screen full now, the rest of the page right after it is painted
    const later = first || (scroll.atBottom() && !olderPages.drew()) ? res.messages.slice(0, -FIRST) : [];
    // a reload after a lost connection redraws the list; the reader stays where they were
    scroll.redraw(first, () => {
      transcript.reset();
      messages.replaceChildren();
      data.resetUsage();
      data.setGoal(res.goal);
      applySession(res.session);
      transcript.expect(later);
      for (const message of res.messages.slice(later.length)) transcript.history(message);
      olderPages.reset(res, later);
      for (const approval of res.pendingApprovals ?? []) transcript.approval(approval);
      transcript.showPending();
      tasks.reset(res.tasks ?? [], !!res.process);
    });
  }
  async function load() {
    loadSeq += 1;
    const seq = loadSeq;
    const stale = () => disposed || seq !== loadSeq;
    feed.hold();
    const opening = !loaded;
    const known = opening ? cache.get(id) : null;
    if (known) {
      const now = state.get().sessions.find((s) => s.id === id);
      draw(now ? { ...known, session: now } : known);
      composer.focus();
    } else messages.setAttribute('aria-busy', 'true');
    /** @type {SessionDetail} */
    let res;
    try {
      res = await client
        .request('sessions.get', windowParams(id, olderPages.oldest()))
        // the oldest message shown was taken out meanwhile
        .catch((e) =>
          olderPages.oldest() && e?.code === 'not_found' ? client.request('sessions.get', windowParams(id, null)) : Promise.reject(e),
        );
    } catch (e) {
      if (stale()) return;
      messages.removeAttribute('aria-busy');
      const code = /** @type {RequestError | null | undefined} */ (e)?.code;
      // what is known stays readable while the daemon is away; the reconnect loads it again
      if (known && code !== 'not_found') {
        feed.release();
        return;
      }
      cache.drop(id);
      showLoadError(e);
      return;
    }
    if (stale()) return;
    cache.put(id, res);
    try {
      if (known && drawn && sameHistory(drawn, res)) {
        data.setGoal(res.goal);
        applySession(res.session);
        tasks.reset(res.tasks ?? [], !!res.process);
      } else draw(res);
    } finally {
      messages.removeAttribute('aria-busy');
      feed.release();
    }
    olderPages.fill();
    if (opening && !known) composer.focus();
    loadModels();
    loadLimits();
    // the daemon reads the commands and skills from disk: not for a session that is only clicked past
    clearTimeout(commandsTimer);
    commandsTimer = setTimeout(loadCommands, 150);
  }

  /**
   * The browser finds only what is on screen, so the rest of the history comes first.
   * @param {KeyboardEvent} e
   */
  const findAll = (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
      transcript.unfoldAll();
      olderPages.all();
    }
  };
  document.addEventListener('keydown', findAll);
  const offs = [
    client.on('profile.limits', (e) => {
      if (disposed) return;
      data.setLimitsOf(e);
      if (data.session) {
        renderComposer();
        renderBanner();
      }
    }),
    client.on('reconnected', () => {
      if (!disposed) load();
    }),
    () => document.removeEventListener('keydown', findAll),
    (() => {
      /** @param {Event} e */
      const onUndone = (e) => {
        if (/** @type {CustomEvent<{ sid: string }>} */ (e).detail?.sid === id && !disposed) takeBack();
      };
      window.addEventListener('ez:undone', onUndone);
      return () => window.removeEventListener('ez:undone', onUndone);
    })(),
    (() => {
      // every change of every session comes by here, and hardly any of it shows in this view
      const shown = () => {
        const s = state.get();
        return [s.profiles, s.memory, s.prompts, s.computer, s.settings, s.updating];
      };
      let last = shown();
      return state.subscribe(() => {
        const next = shown();
        if (next.every((v, i) => v === last[i])) return;
        last = next;
        if (data.session && !disposed) {
          renderHeader();
          renderComposer();
        }
      });
    })(),
  ];
  composer.focus();
  takeBack();
  load();

  return () => {
    disposed = true;
    ctx.clearAccount(profileBtn);
    feed.dispose();
    for (const off of offs) off();
    transcript.dispose();
    olderPages.dispose();
    scroll.dispose();
    working.dispose();
    sidePane.dispose();
    closeAllDialogs();
  };
}
