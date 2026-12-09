// The browser views of the side panel: one per session tab, laid over the panel's stage, and the tabs saved for the next start.
const { WebContentsView } = require('electron');
const { mayOpenTab, normUrl } = require('./guards.cjs');
const { nextSeq, parseTabs, readOrEmpty, serializeTabs, sessionEntry, writePrivate } = require('./restore.cjs');

/** @typedef {import('./guards.cjs').TabMeta} Meta */

/**
 * @param {{ window: () => Electron.BrowserWindow | null, push: <C extends keyof EzaiPushChannels>(channel: C, payload: EzaiPushChannels[C]) => void,
 *   dialogs: ReturnType<typeof import('./dialogs.cjs').createDialogs>, partition: string, file: string, first: boolean }} o
 *   `first` is false in a second copy of the app, which leaves the saved tabs alone
 */
function createTabs({ window, push, dialogs, partition, file, first }) {
  /** @type {Map<string, WebContentsView>} by `${sid}:${tabId}` */
  const views = new Map();
  /** @type {Map<string, Meta>} by session id */
  const metas = new Map();
  /** @type {(sid: string, tabId: string) => string} */
  const key = (sid, tabId) => `${sid}:${tabId}`;
  const live = () => {
    const w = window();
    return w && !w.isDestroyed() ? w : null;
  };

  /** The tabs of every session as last seen, also of sessions whose panel this run has not opened yet, and the page the window showed. */
  const saved = parseTabs(first ? readOrEmpty(file) : '', Date.now());
  /** @type {NodeJS.Timeout | null} */
  let saveTimer = null;
  function store() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    try {
      writePrivate(file, serializeTabs(saved));
    } catch {}
  }
  function storeSoon() {
    saveTimer ??= setTimeout(store, 1000);
  }
  /** @param {string} sid */
  function noteTabs(sid) {
    const before = saved.sessions.get(sid);
    const e = sessionEntry(tabsOf(sid), Date.now());
    // a tab still loading (or failing to load) its page reports no URL yet: it keeps the one it was opened with
    if (e) for (const tab of e.tabs) tab.url ||= before?.tabs.find((b) => b.id === tab.id)?.url ?? '';
    if (e) saved.sessions.set(sid, e);
    else saved.sessions.delete(sid);
    storeSoon();
  }
  /**
   * The tabs a session had when the app last ran come back the first time its panel opens. The web app binds each to
   * the daemon when it sees them, as it does any tab.
   * @param {string} sid
   */
  function restore(sid) {
    const s = saved.sessions.get(sid);
    if (metas.has(sid) || !s || !live()) return;
    const m = metaOf(sid);
    m.seq = nextSeq(s.tabs.map((tab) => tab.id));
    for (const tab of s.tabs) viewFor(sid, tab.id, tab.url || undefined);
    m.active = s.active ?? m.order[0] ?? null;
  }

  /**
   * Creates the entry, so only for what opens a tab; what merely asks uses `metas.get`.
   * @param {string} sid
   */
  function metaOf(sid) {
    let m = metas.get(sid);
    if (!m) {
      m = { order: [], active: null, rect: null, seq: 0 };
      metas.set(sid, m);
    }
    return m;
  }
  /**
   * @param {string} sid
   * @returns {EzaiBrowserTabs}
   */
  function tabsOf(sid) {
    const m = metas.get(sid);
    return {
      active: m?.active ?? null,
      tabs: (m?.order ?? []).map((id) => {
        const wc = views.get(key(sid, id))?.webContents;
        const d = dialogs.get(sid, id);
        return {
          id,
          url: wc && !wc.isDestroyed() ? wc.getURL() : '',
          title: wc && !wc.isDestroyed() ? wc.getTitle() : '',
          dialog: d ? { id: d.id, type: d.type, message: d.message, origin: d.origin } : null,
        };
      }),
    };
  }
  /** @param {string} sid */
  function sendTabs(sid) {
    if (!live()) return;
    push('ezai:browser-tabs', { sid, ...tabsOf(sid) });
    noteTabs(sid);
  }
  /**
   * @param {string} sid
   * @param {string} tabId
   * @param {WebContentsView} view
   */
  function sendState(sid, tabId, view) {
    if (!live()) return;
    const wc = view.webContents;
    if (metas.get(sid)?.active === tabId) {
      push('ezai:browser-state', {
        sid,
        tabId,
        url: wc.getURL(),
        title: wc.getTitle(),
        loading: wc.isLoading(),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      });
    }
    sendTabs(sid);
  }

  /** @param {string} sid */
  function layout(sid) {
    const m = metas.get(sid);
    if (!m) return;
    for (const id of m.order) {
      const v = views.get(key(sid, id));
      if (!v) continue;
      // the panel shows the dialog of the page in the view's place
      const r = id === m.active && !dialogs.has(sid, id) ? m.rect : null;
      if (r) v.setBounds({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
      v.setVisible(!!r);
    }
  }
  /** Hides every view until the app lays its panel out again. */
  function hideAll() {
    for (const [sid, m] of metas) {
      m.rect = null;
      layout(sid);
    }
  }

  /**
   * Removing a view from the window alone would leave its page running.
   * @param {WebContentsView} v
   */
  function destroyView(v) {
    live()?.contentView.removeChildView(v);
    if (!v.webContents.isDestroyed()) v.webContents.close();
  }

  /**
   * @param {string} sid
   * @param {string} tabId
   * @param {string} [firstUrl] the page a new view loads
   * @returns {WebContentsView}
   */
  function viewFor(sid, tabId, firstUrl = 'about:blank') {
    const had = views.get(key(sid, tabId));
    if (had && !had.webContents.isDestroyed()) return had;
    const win = live();
    if (!win) throw new Error('the app window is closed');
    const v = new WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: true } });
    v.setBackgroundColor('#ffffff');
    v.setVisible(false);
    const wc = v.webContents;
    const st = () => sendState(sid, tabId, v);
    wc.on('did-navigate', st);
    wc.on('did-navigate-in-page', st);
    wc.on('page-title-updated', st);
    wc.on('did-start-loading', st);
    wc.on('did-stop-loading', st);
    wc.setWindowOpenHandler(({ url }) => {
      if (live() && mayOpenTab(metas.get(sid))) open(sid, url);
      return { action: 'deny' };
    });
    dialogs.takeOver(sid, tabId, wc);
    win.contentView.addChildView(v);
    views.set(key(sid, tabId), v);
    const m = metaOf(sid);
    if (!m.order.includes(tabId)) m.order.push(tabId);
    if (!m.active) m.active = tabId;
    wc.loadURL(firstUrl).catch(() => {});
    return v;
  }

  /**
   * The web app binds the tab to the daemon when it sees the tabs event.
   * @param {string} sid
   * @param {string} url empty for a blank tab
   * @param {string} [tabId]
   * @returns {string} the tab id
   */
  function open(sid, url, tabId) {
    const m = metaOf(sid);
    const id = tabId || `t${++m.seq}`;
    const had = views.has(key(sid, id));
    // a second loadURL right after the view's first one can leave it on that first page
    const v = viewFor(sid, id, url ? normUrl(url) : undefined);
    m.active = id;
    if (url && had) v.webContents.loadURL(normUrl(url)).catch(() => {});
    layout(sid);
    sendTabs(sid);
    return id;
  }

  /**
   * @param {string} sid
   * @param {string} tabId
   */
  function drop(sid, tabId) {
    const k = key(sid, tabId),
      v = views.get(k);
    if (!v) return;
    views.delete(k);
    destroyView(v);
  }
  /** @param {string} sid */
  function closeSession(sid) {
    for (const id of metas.get(sid)?.order ?? []) drop(sid, id);
    metas.delete(sid);
    saved.sessions.delete(sid);
    storeSoon();
  }
  /** The views outlive the window: their pages and CDP targets would keep running. */
  function closeAll() {
    for (const v of views.values()) destroyView(v);
    views.clear();
    metas.clear();
  }

  /**
   * The daemon finds a view by its CDP target id.
   * @param {Electron.WebContents} wc
   * @returns {Promise<string>}
   */
  async function targetIdOf(wc) {
    const dbg = wc.debugger;
    const was = dbg.isAttached();
    if (!was) dbg.attach('1.3');
    try {
      return String((await dbg.sendCommand('Target.getTargetInfo')).targetInfo.targetId);
    } finally {
      if (!was && !dialogs.isFollowed(wc)) dbg.detach();
    }
  }

  return {
    metas,
    saved,
    /** @type {(sid: string, tabId: string) => WebContentsView | undefined} */
    view: (sid, tabId) => views.get(key(sid, tabId)),
    metaOf,
    tabsOf,
    restore,
    store,
    storeSoon,
    sendTabs,
    sendState,
    layout,
    hideAll,
    viewFor,
    open,
    drop,
    closeSession,
    closeAll,
    targetIdOf,
  };
}

module.exports = { createTabs };
