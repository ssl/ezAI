// Bootstrap: config, token, connect, settings, then shell and router.

import { accountsView } from './components/accounts-view.js';
import { agentsView } from './components/agents.js';
import { filesView } from './components/files.js';
import { imagesView } from './components/images.js';
import { masterView } from './components/master.js';
import { mcpView } from './components/mcp.js';
import { memoryView } from './components/memory.js';
import { modelsView } from './components/models.js';
import { newSessionView } from './components/new-session.js';
import { mountNotifications } from './components/notifications.js';
import { bindPaletteKey } from './components/palette.js';
import { promptsView } from './components/prompts.js';
import { routinesView } from './components/routines.js';
import { desktop } from './components/session/browser-pane.js';
import { sessionView } from './components/session.js';
import { settingsView } from './components/settings.js';
import { mountSidebar } from './components/sidebar.js';
import { skillsView } from './components/skills.js';
import { usageView } from './components/usage.js';
import { forgetSession } from './core/drafts.js';
import { setImageFetcher } from './core/images.js';
import { sessionCache } from './core/session-cache.js';
import { createSettingsSync } from './core/settings-sync.js';
import { createStore, splitToken, tokenStore } from './core/store.js';
import { applyTheme, createState, h, icon, loadI18n, route, startRouter, t } from './core/ui.js';
import { afterUpdate } from './core/update.js';
import { EzClient } from './core/ws.js';

// lets the styles hide what only a script can reveal (the phone drawer, rail tooltips)
document.documentElement.classList.add('js');

async function boot() {
  /** @type {AppConfig} */
  const config = await fetch('config.json')
    .then((r) => r.json())
    .catch(() => ({ store: 'daemon' }));
  const fromHash = splitToken(location.hash);
  if (fromHash.token || fromHash.pair) history.replaceState(null, '', `${location.pathname}${fromHash.hash}`);
  const wsUrl = config.daemonUrl ?? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  /** @type {Awaited<ReturnType<typeof signIn>>} */
  let signedIn;
  for (let n = 0; ; n++) {
    signedIn = await signIn(wsUrl, fromHash.token, fromHash.pair);
    // no word from the daemon says nothing about the token: it stays, and the page keeps trying
    if (signedIn !== 'login.unreachable') break;
    window.ezaiStart?.say('offline');
    await new Promise((resolve) => setTimeout(resolve, Math.min(8000, 500 * 2 ** n)));
  }
  await window.ezaiStart?.styles;
  if (!signedIn || typeof signedIn === 'string') return showLogin(config, signedIn ?? undefined);
  const client = signedIn;
  setImageFetcher((ref) =>
    ref.startsWith('picture:') ? client.request('images.get', { id: ref.slice(8) }) : client.request('sessions.image', { ref }),
  );
  const store = createStore(config.store ?? 'daemon', client);
  const state = createState(
    /** @type {AppState} */ ({
      profiles: [],
      sessions: [],
      settings: { language: 'en', theme: 'default-dark', autoCompact: true, autoCompactPercent: 80 },
      update: null,
      updating: false,
      memory: null,
      prompts: null,
      computer: null,
    }),
  );

  const reloadLanguage = async () => loadI18n(state.get().settings.language);
  const reloadTheme = async () => {
    const id = config.theme ?? state.get().settings.theme ?? 'default-dark';
    try {
      applyTheme(await client.request('themes.get', { id }));
    } catch {
      applyTheme(
        await fetch(`themes/${id}.json`)
          .then((r) => r.json())
          .catch(() => ({ id, mode: 'dark', tokens: {} })),
      );
    }
  };
  /** @type {ViewContext} */
  const ctx = {
    client,
    store,
    state,
    config,
    reloadLanguage,
    reloadTheme,
    // the shell fills these in once it is on screen
    setHeader: () => {},
    setAccount: () => {},
    clearAccount: () => {},
  };

  // asked for side by side: from far away every round trip counts
  const hello = client
    .request('hello')
    .then((r) => r.rev)
    .catch(() => null);
  const lists = Promise.all([client.request('profiles.list').catch(() => null), client.request('sessions.list').catch(() => null)]);
  const settings = await client.request('settings.get').catch(() => state.get().settings);
  state.set({ settings });
  await Promise.all([ctx.reloadLanguage(), ctx.reloadTheme()]);
  const syncSettings = createSettingsSync({
    shown: settings,
    current: () => state.get().settings,
    set: (next) => state.set({ settings: next }),
    reloadLanguage,
    reloadTheme,
    redraw: () => renderShell(),
  });
  client.on('settings.updated', (e) => syncSettings(e.settings));

  client.on('profile.updated', (e) => {
    if (e.profile) state.set({ profiles: state.get().profiles.map((p) => (p.id === e.profile.id ? e.profile : p)) });
  });
  client.on('profiles.changed', (e) => {
    if (Array.isArray(e.profiles)) state.set({ profiles: e.profiles });
  });
  const refreshProfiles = () =>
    client
      .request('profiles.list')
      .then((profiles) => state.set({ profiles }))
      .catch(() => {});
  const refreshSessions = () =>
    client
      .request('sessions.list')
      .then((sessions) => {
        state.set({ sessions });
        desktop()?.keep?.(sessions.map((x) => x.id));
      })
      .catch(() => {});
  const refreshMemory = () =>
    client
      .request('memory.list')
      .then((memory) => state.set({ memory }))
      .catch(() => {});
  client.on('memory.updated', (e) => state.set({ memory: e.blocks }));
  const refreshPrompts = () =>
    client
      .request('prompts.list')
      .then((prompts) => state.set({ prompts }))
      .catch(() => {});
  client.on('prompts.updated', (e) => state.set({ prompts: e.prompts }));
  const refreshComputer = () =>
    client
      .request('computer.status')
      .then((computer) => state.set({ computer }))
      .catch(() => {});
  client.on('computer.updated', (e) => {
    const cur = state.get().computer;
    if (cur) state.set({ computer: { ...cur, enabled: e.enabled } });
  });
  client.on('session.updated', (e) =>
    state.set((s) => {
      const i = s.sessions.findIndex((x) => x.id === e.session.id);
      const sessions = [...s.sessions];
      if (i >= 0) sessions[i] = e.session;
      else sessions.unshift(e.session);
      return { sessions };
    }),
  );
  client.on('session.deleted', (e) => {
    state.set((s) => ({ sessions: s.sessions.filter((x) => x.id !== e.id) }));
    forgetSession(e.id);
    // the desktop app keeps a session's browser views until it is told the session is gone
    desktop()
      ?.close(e.id)
      .catch(() => {});
  });

  /** Commit this page was loaded from; null when the daemon does not say. */
  let bootRev = await hello;
  /** @type {{ web: boolean, desktop: boolean } | null} an applied update that waits for the daemon to restart */
  let applied = null;
  /** @param {{ web: boolean, desktop: boolean }} changed */
  /** @param {{ web: boolean, desktop: boolean }} changed @returns {boolean} whether the page goes away for the new version */
  const finishUpdate = (changed) => {
    const step = afterUpdate(changed, !!window.ezaiDesktop?.relaunch);
    if (step === 'relaunch') window.ezaiDesktop?.relaunch?.();
    else if (step === 'reload') location.reload();
    return step !== 'none';
  };
  const refreshUpdate = () =>
    client
      .request('update.status')
      .then((update) => {
        // a state change redraws its listeners, so only set it when something changed
        if (JSON.stringify(update) !== JSON.stringify(state.get().update)) state.set({ update });
      })
      .catch(() => {});
  // the daemon checks origin itself; asking for the status costs no network
  client.on('update.status', refreshUpdate);
  client.on('update.progress', (e) => {
    if (e.phase === 'restart') state.set({ updating: true });
  });
  client.on('update.applied', (e) => {
    if (!e.daemon) return void finishUpdate(e);
    applied = e;
    state.set({ updating: true });
  });
  refreshUpdate();

  client.on('reconnected', async () => {
    const rev = await client
      .request('hello')
      .then((r) => r.rev)
      .catch(() => bootRev);
    // without the event only the web files are known to be stale
    // an update of the daemon alone changes nothing on this page: it carries on as after any reconnect
    if (rev !== bootRev && finishUpdate(applied ?? { web: true, desktop: false })) return;
    bootRev = rev;
    applied = null;
    if (state.get().updating) state.set({ updating: false });
    client
      .request('settings.get')
      .then(syncSettings)
      .catch(() => {});
    refreshUpdate();
    refreshProfiles();
    refreshSessions();
    refreshMemory();
    refreshPrompts();
    refreshComputer();
  });
  const [profiles, sessions] = await lists;
  if (profiles) state.set({ profiles });
  if (sessions) {
    state.set({ sessions });
    desktop()?.keep?.(sessions.map((x) => x.id));
  }
  refreshMemory();
  refreshPrompts();
  refreshComputer();

  sessionCache(client).warm(state.get().sessions);

  let routesSet = false;
  /** @type {(() => void)[]} listeners of the shell on screen, removed before it is drawn again */
  let shellOffs = [];
  function renderShell() {
    for (const off of shellOffs) off();
    const app = h('div', { 'data-part': 'app' });
    const sidebar = h('aside', { 'data-part': 'sidebar', 'aria-label': t('nav.sidebar') });
    const title = h('h1', {}, 'ezAI');
    const headerExtra = h('div', { 'data-part': 'header-actions' });
    const account = h('div', { 'data-part': 'topbar-account' });
    const connStatus = h('span', { 'data-part': 'conn-status', 'data-status': client.status, 'aria-live': 'polite' });
    const topbar = h(
      'header',
      { 'data-part': 'topbar' },
      h(
        'button',
        {
          class: 'ez-btn ez-glass',
          'data-size': 'icon',
          'data-part': 'menu-toggle',
          'aria-label': t('nav.menu'),
          onclick: () => {
            app.dataset.drawer = app.dataset.drawer === 'open' ? '' : 'open';
          },
        },
        icon('menu'),
      ),
    );
    const header = h('div', { 'data-part': 'header' }, title, headerExtra);
    const view = h('div', { 'data-part': 'view', id: 'main' });
    app.append(sidebar, topbar, h('main', { 'data-part': 'main' }, header, view));
    app.addEventListener('click', (e) => {
      if (app.dataset.drawer === 'open' && e.target === app) app.dataset.drawer = '';
    });
    document.body.replaceChildren(app);
    // on a phone the closed drawer is off screen: keep it out of reach of the keyboard too
    const narrow = matchMedia('(max-width: 767px)');
    const syncDrawer = () => {
      sidebar.inert = narrow.matches && app.dataset.drawer !== 'open';
    };
    const drawerWatch = new MutationObserver(syncDrawer);
    drawerWatch.observe(app, { attributes: true, attributeFilter: ['data-drawer'] });
    narrow.addEventListener('change', syncDrawer);
    syncDrawer();
    const updateConn = () => {
      connStatus.dataset.status = client.status;
      // a daemon that restarts for an update is away on purpose
      const updating = state.get().updating && client.status !== 'unauthorized';
      connStatus.textContent = client.status === 'open' ? '' : updating ? t('update.restarting') : t(`conn.${client.status}`);
    };
    const offStatus = client.on('status', updateConn);
    const offUpdating = state.subscribe(updateConn);
    updateConn();
    ctx.setHeader = (text, ...nodes) => {
      // a page outside a session carries its own head
      header.hidden = !text;
      title.textContent = text;
      headerExtra.replaceChildren(...nodes.filter(/** @returns {n is Node | string} */ (n) => n != null && n !== false));
    };
    ctx.setAccount = (node) => {
      account.replaceChildren(...(node ? [node] : []));
    };
    ctx.clearAccount = (node) => {
      if (node && node.parentNode === account) node.remove();
    };
    const closeDrawer = () => {
      app.dataset.drawer = '';
    };
    window.addEventListener('ez:route', closeDrawer);
    const offSidebar = mountSidebar(sidebar, ctx, topbar, connStatus, account);
    ctx.showNotifications ??= mountNotifications(ctx);
    ctx.showNotifications();
    if (!routesSet) {
      route('/', (p, o) => newSessionView(p, o, ctx));
      route('/new', (p, o) => newSessionView(p, o, ctx));
      route('/s/:id', (p, o) => sessionView(p, o, ctx));
      route('/master', (p, o) => masterView(p, o, ctx));
      route('/files', (p, o) => filesView(p, o, ctx));
      route('/images', (p, o) => imagesView(p, o, ctx));
      route('/models', (p, o) => modelsView(p, o, ctx));
      route('/agents', (p, o) => agentsView(p, o, ctx));
      route('/routines', (p, o) => routinesView(p, o, ctx));
      route('/usage', (p, o) => usageView(p, o, ctx));
      route('/memory', (p, o) => memoryView(p, o, ctx));
      route('/mcp', (p, o) => mcpView(p, o, ctx));
      route('/skills', (p, o) => skillsView(p, o, ctx));
      route('/prompts', (p, o) => promptsView(p, o, ctx));
      route('/settings', (p, o) => settingsView(p, o, ctx));
      route('/accounts', (p, o) => accountsView(p, o, ctx));
      bindPaletteKey(ctx);
      routesSet = true;
    }
    // the router moves to the new view element, so a navigation still mounts a view once
    const stopRouter = startRouter(view);
    shellOffs = [
      stopRouter,
      offSidebar,
      offStatus,
      offUpdating,
      () => window.removeEventListener('ez:route', closeDrawer),
      () => narrow.removeEventListener('change', syncDrawer),
      () => drawerWatch.disconnect(),
    ];
  }
  renderShell();
  window.ezaiStart?.done();
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && client.wake());
  window.addEventListener('pageshow', (e) => e.persisted && client.wake());
  window.addEventListener('online', () => client.wake());
}

/**
 * With the token from the URL, else the stored one. Any site can open this page with a #token, so it replaces the stored
 * one only once the daemon accepted it. Null when there is no token, else the i18n key of what went wrong.
 * @param {string} wsUrl
 * @param {string | null} fromHash
 * @param {string | null} pair a one-time pairing code from a sign-in code
 * @returns {Promise<Client | 'login.invalid' | 'login.unreachable' | 'login.pairFailed' | null>}
 */
async function signIn(wsUrl, fromHash, pair) {
  const stored = tokenStore.get();
  if (pair) {
    // a sign-in code: the daemon swaps it for a token of this device, which is kept instead
    const client = new EzClient(wsUrl, '', pair);
    try {
      await client.connect();
      tokenStore.set(client.token);
      return client;
    } catch (e) {
      if (/** @type {RequestError} */ (e).code !== 4001) return 'login.unreachable';
      if (!fromHash && !stored) return 'login.pairFailed';
    }
  }
  /** @type {string[]} */
  const tried = [];
  for (const token of [fromHash, stored]) if (token && !tried.includes(token)) tried.push(token);
  if (!tried.length) return null;
  for (const token of tried) {
    const client = new EzClient(wsUrl, token);
    try {
      await client.connect();
    } catch (e) {
      if (/** @type {RequestError} */ (e).code !== 4001) return 'login.unreachable';
      if (token === stored) tokenStore.clear();
      continue;
    }
    if (token !== stored) tokenStore.set(token);
    return client;
  }
  return 'login.invalid';
}

/**
 * @param {AppConfig} config
 * @param {string} [errorKey] i18n key of what went wrong
 */
async function showLogin(config, errorKey) {
  await loadI18n(navigator.language?.startsWith('nl') ? 'nl' : 'en');
  applyTheme(
    await fetch(`themes/${config.theme ?? 'default-dark'}.json`)
      .then((r) => r.json())
      .catch(() => ({ id: 'default-dark', mode: 'dark', tokens: {} })),
  );
  const input = h('input', { class: 'ez-input', type: 'password', autocomplete: 'off', id: 'token', 'aria-describedby': 'login-help' });
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'login-error' }, errorKey ? t(errorKey) : '');
  const form = h(
    'form',
    {
      class: 'ez-card',
      onsubmit: (e) => {
        e.preventDefault();
        const v = input.value.trim();
        if (!v) {
          err.textContent = t('login.empty');
          return;
        }
        tokenStore.set(v);
        location.reload();
      },
    },
    h('div', { class: 'ez-brand' }, 'ez', h('b', {}, 'AI')),
    h('label', { class: 'ez-label', for: 'token' }, t('login.label')),
    input,
    h('p', { class: 'ez-faint', id: 'login-help' }, t('login.help')),
    err,
    h('button', { class: 'ez-btn', 'data-variant': 'primary', type: 'submit' }, t('login.submit')),
  );
  document.body.replaceChildren(h('div', { 'data-part': 'login' }, form));
  window.ezaiStart?.done();
  input.focus();
}

boot().catch((e) => {
  console.error(e);
  if (window.ezaiStart) window.ezaiStart.fail(e?.message ?? e);
  else document.body.textContent = `ezAI failed to start: ${e?.message ?? e}`;
});
