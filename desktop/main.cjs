// The web app in an Electron window, plus a browser view per session tab in the side panel.
// The daemon drives those views with Playwright over CDP on 127.0.0.1.
const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, nativeImage, session } = require('electron');
const { readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { homedir } = require('node:os');
const {
  activateTab,
  allowPermission,
  cdpSwitches,
  dropTab,
  isAppFrame,
  isAppUrl,
  isExternalUrl,
  isPreload,
  loadApp,
  mayOpenTab,
  normUrl,
  stageRect,
  tokenFor,
} = require('./guards.cjs');
const { tokenRefusal } = require('./listener.cjs');
const {
  appAddress,
  nextSeq,
  parseTabs,
  readOrEmpty,
  restoreSessionCookies,
  routeOf,
  saveSessionCookies,
  serializeTabs,
  sessionEntry,
  writePrivate,
} = require('./restore.cjs');

const DAEMON = process.env.EZAI_URL || 'http://127.0.0.1:7777';
const CDP_PORT = Number(process.env.EZAI_DESKTOP_CDP_PORT || 9339);
const HOME = process.env.EZAI_HOME || join(homedir(), '.ezai');
/** Logins in the browser views survive a restart and stay apart from the app window. */
const BROWSER_PARTITION = 'persist:ezai-browser';

// One Electron process has one debugging port for all its pages, so it lists the app window too: a local program
// that connects can read that page, token included. Web pages cannot (cdpSwitches); see docs/security.md.
const CDP = cdpSwitches(CDP_PORT);
for (const [name, value] of CDP.set) app.commandLine.appendSwitch(name, value);
for (const name of CDP.remove) app.commandLine.removeSwitch(name);
app.setName('ezAI');
// lets a second copy run beside the first, as the e2e run does
if (process.env.EZAI_DESKTOP_USER_DATA) app.setPath('userData', process.env.EZAI_DESKTOP_USER_DATA);
// one app per profile folder: a second one would share the CDP port and the browser partition
const FIRST = app.requestSingleInstanceLock();
if (!FIRST) app.quit();
const TABS_FILE = join(app.getPath('userData'), 'browser-tabs.json');
const COOKIES_FILE = join(app.getPath('userData'), 'browser-session-cookies.json');

/** @type {BrowserWindow | null} */
let win = null;
/**
 * Keyed by `${sid}:${tabId}`.
 * @type {Map<string, WebContentsView>}
 */
const views = new Map();
/** @typedef {import('./guards.cjs').TabMeta} Meta */
/** @type {Map<string, Meta>} by session id */
const metas = new Map();
/** @type {(sid: string, tabId: string) => string} */
const key = (sid, tabId) => `${sid}:${tabId}`;
/**
 * The alert or confirm a view's page waits on, by view key, while the app shows it in the panel.
 * @type {Map<string, EzaiBrowserDialog & { answer(accept: boolean): void }>}
 */
const dialogs = new Map();
let dialogSeq = 0;

/** The tabs of every session as last seen, also of sessions whose panel this run has not opened yet, and the page the window showed. */
const saved = parseTabs(FIRST ? readOrEmpty(TABS_FILE) : '', Date.now());
/** @type {NodeJS.Timeout | null} */
let saveTimer = null;
function storeTabs() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  try {
    writePrivate(TABS_FILE, serializeTabs(saved));
  } catch {}
}
function storeSoon() {
  saveTimer ??= setTimeout(storeTabs, 1000);
}
/** @param {string} sid */
function noteTabs(sid) {
  const before = saved.sessions.get(sid);
  const e = sessionEntry(tabsOf(sid), Date.now());
  // a tab still loading (or failing to load) its page reports no URL yet: it keeps the one it was opened with
  if (e) for (const t of e.tabs) t.url ||= before?.tabs.find((b) => b.id === t.id)?.url ?? '';
  if (e) saved.sessions.set(sid, e);
  else saved.sessions.delete(sid);
  storeSoon();
}
/**
 * The tabs a session had when the app last ran come back the first time its panel opens. The web app binds each to
 * the daemon when it sees them, as it does any tab.
 * @param {string} sid
 */
function restoreTabs(sid) {
  const s = saved.sessions.get(sid);
  if (metas.has(sid) || !s || !win || win.isDestroyed()) return;
  const m = metaOf(sid);
  m.seq = nextSeq(s.tabs.map((t) => t.id));
  for (const t of s.tabs) viewFor(sid, t.id, t.url || undefined);
  m.active = s.active ?? m.order[0] ?? null;
}

function token() {
  return tokenFor(DAEMON, process.env.EZAI_TOKEN, () => {
    try {
      return readFileSync(join(HOME, 'token'), 'utf8').trim();
    } catch {
      return '';
    }
  });
}

/**
 * A browser view has no preload, so only the top frame of the app window on a daemon page should ever send.
 * @param {Electron.IpcMainEvent | Electron.IpcMainInvokeEvent} e
 */
function fromApp(e) {
  return !!win && !win.isDestroyed() && e.sender === win.webContents && isAppFrame(e.senderFrame, DAEMON);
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
      const d = dialogs.get(key(sid, id));
      return {
        id,
        url: wc && !wc.isDestroyed() ? wc.getURL() : '',
        title: wc && !wc.isDestroyed() ? wc.getTitle() : '',
        dialog: d ? { id: d.id, type: d.type, message: d.message, origin: d.origin } : null,
      };
    }),
  };
}
/**
 * @template {keyof EzaiPushChannels} C
 * @param {C} channel
 * @param {EzaiPushChannels[C]} payload
 */
function push(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
/** @param {string} sid */
function sendTabs(sid) {
  if (!win || win.isDestroyed()) return;
  push('ezai:browser-tabs', { sid, ...tabsOf(sid) });
  noteTabs(sid);
}

/**
 * @param {string} sid
 * @param {string} tabId
 * @param {WebContentsView} view
 */
function sendState(sid, tabId, view) {
  if (!win || win.isDestroyed()) return;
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

/**
 * @param {string} sid
 */
function layout(sid) {
  const m = metas.get(sid);
  if (!m) return;
  for (const id of m.order) {
    const v = views.get(key(sid, id));
    if (!v) continue;
    // the panel shows the dialog of the page in the view's place
    const r = id === m.active && !dialogs.has(key(sid, id)) ? m.rect : null;
    if (r) v.setBounds({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
    v.setVisible(!!r);
  }
}

/**
 * Removing a view from the window alone would leave its page running.
 * @param {WebContentsView} v
 */
function destroyView(v) {
  if (win && !win.isDestroyed()) win.contentView.removeChildView(v);
  if (!v.webContents.isDestroyed()) v.webContents.close();
}

/**
 * @param {string} sid
 * @param {string} tabId
 * @param {string} [first] the page a new view loads
 * @returns {WebContentsView}
 */
function viewFor(sid, tabId, first = 'about:blank') {
  const had = views.get(key(sid, tabId));
  if (had && !had.webContents.isDestroyed()) return had;
  if (!win || win.isDestroyed()) throw new Error('the app window is closed');
  const v = new WebContentsView({ webPreferences: { partition: BROWSER_PARTITION, sandbox: true, contextIsolation: true } });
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
    if (win && !win.isDestroyed() && mayOpenTab(metas.get(sid))) openTab(sid, url);
    return { action: 'deny' };
  });
  panelDialogs(sid, tabId, wc);
  win.contentView.addChildView(v);
  views.set(key(sid, tabId), v);
  const m = metaOf(sid);
  if (!m.order.includes(tabId)) m.order.push(tabId);
  if (!m.active) m.active = tabId;
  wc.loadURL(first).catch(() => {});
  return v;
}

/**
 * The web app binds the tab to the daemon when it sees the tabs event.
 * @param {string} sid
 * @param {string} url empty for a blank tab
 * @param {string} [tabId]
 * @returns {string} the tab id
 */
function openTab(sid, url, tabId) {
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

/** Views whose debugger stays attached, to hear when someone else answered a dialog. @type {WeakSet<Electron.WebContents>} */
const following = new WeakSet();

/**
 * Electron shows a page's alert or confirm as a message box modal to the whole app, which froze the app until it was answered.
 * The panel shows it instead. `-run-dialog` is Electron's own event for these dialogs (lib/browser/api/web-contents.ts in Electron 45);
 * its listener there is the one that opens the message box. prompt() throws in Electron's pages, and a leave-page dialog is
 * answered by Electron itself (the page stays), so neither ever shows.
 * @param {string} sid
 * @param {string} tabId
 * @param {Electron.WebContents} wc
 */
function panelDialogs(sid, tabId, wc) {
  const k = key(sid, tabId);
  const done = () => {
    if (!dialogs.delete(k)) return;
    layout(sid);
    sendTabs(sid);
  };
  /** @type {NodeJS.EventEmitter} */ (wc).removeAllListeners('-run-dialog');
  /** @type {NodeJS.EventEmitter} */ (wc).on(
    '-run-dialog',
    /** @type {(info: { frame?: { origin?: string } | null, dialogType: string, messageText: string }, callback: (ok: boolean, text: string) => void) => void} */
    (info, callback) => {
      dialogs.get(k)?.answer(false);
      dialogs.set(k, {
        id: ++dialogSeq,
        type: info.dialogType === 'confirm' ? 'confirm' : 'alert',
        message: String(info.messageText ?? '').slice(0, 10_000),
        origin: String(info.frame?.origin ?? ''),
        answer: (ok) => {
          done();
          if (!wc.isDestroyed()) callback(ok, '');
        },
      });
      followDialogs(wc, done);
      layout(sid);
      sendTabs(sid);
    },
  );
  /** @type {NodeJS.EventEmitter} */ (wc).on('-cancel-dialogs', done);
  wc.once('destroyed', () => dialogs.delete(k));
}

/**
 * The daemon may answer a dialog over CDP while the panel shows it; the panel then lets it go.
 * @param {Electron.WebContents} wc
 * @param {() => void} closed
 */
function followDialogs(wc, closed) {
  if (following.has(wc) || wc.isDestroyed()) return;
  const dbg = wc.debugger;
  try {
    if (!dbg.isAttached()) dbg.attach('1.3');
  } catch {
    return;
  }
  following.add(wc);
  dbg.on('message', (_e, method) => {
    if (method === 'Page.javascriptDialogClosed') closed();
  });
  dbg.on('detach', () => following.delete(wc));
  dbg.sendCommand('Page.enable').catch(() => {});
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
    if (!was && !following.has(wc)) dbg.detach();
  }
}

// IPC from the web app. Channel names and reply types come from web/types/globals.d.ts.
// Arguments come from the renderer, so each handler gets them as unknown and checks them itself.
/**
 * Registers a handler that only answers the app.
 * @template {keyof EzaiInvokeChannels} C
 * @param {C} channel
 * @param {(...args: EzaiUntrusted<EzaiInvokeChannels[C]>) => ReturnType<EzaiInvokeChannels[C]> | Promise<ReturnType<EzaiInvokeChannels[C]>>} fn
 */
function handle(channel, fn) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!fromApp(e)) throw new Error(`${channel}: not from the app window`);
    return fn(.../** @type {EzaiUntrusted<EzaiInvokeChannels[C]>} */ (args));
  });
}
/**
 * Like handle, for one-way messages.
 * @template {keyof EzaiSendChannels} C
 * @param {C} channel
 * @param {(...args: EzaiUntrusted<EzaiSendChannels[C]>) => void} fn
 */
function on(channel, fn) {
  ipcMain.on(channel, (e, ...args) => {
    if (fromApp(e)) fn(.../** @type {EzaiUntrusted<EzaiSendChannels[C]>} */ (args));
  });
}

handle('ezai:browser-attach', async (rawSid, tabId) => {
  const sid = String(rawSid);
  restoreTabs(sid);
  const m = metaOf(sid);
  const id = tabId ? String(tabId) : m.active || (m.order[0] ?? `t${++m.seq}`);
  const v = viewFor(sid, id);
  layout(sid);
  sendState(sid, id, v);
  return { tabId: id, targetId: await targetIdOf(v.webContents), cdpPort: CDP_PORT, ...tabsOf(sid) };
});
handle('ezai:browser-tabs', (sid) => tabsOf(String(sid)));
handle('ezai:browser-dialog', (sid, tabId, id, accept) => {
  const d = dialogs.get(key(String(sid), String(tabId)));
  // a click meant for a dialog that is gone must not answer the next one
  if (d && d.id === id) d.answer(accept === true);
});
handle('ezai:browser-new-tab', (rawSid, url, tabId) => {
  const sid = String(rawSid);
  restoreTabs(sid);
  return openTab(sid, url ? String(url) : '', tabId ? String(tabId) : undefined);
});
handle('ezai:browser-activate', (rawSid, rawTabId) => {
  const sid = String(rawSid);
  const tabId = String(rawTabId);
  if (!activateTab(metas, sid, tabId)) return;
  layout(sid);
  const v = views.get(key(sid, tabId));
  if (v) sendState(sid, tabId, v);
});
handle('ezai:browser-close-tab', (rawSid, rawTabId) => {
  const sid = String(rawSid);
  const tabId = String(rawTabId);
  const m = dropTab(metas, sid, tabId);
  if (!m) return;
  const k = key(sid, tabId),
    v = views.get(k);
  if (v) {
    views.delete(k);
    destroyView(v);
  }
  layout(sid);
  sendTabs(sid);
  const nv = m.active ? views.get(key(sid, m.active)) : null;
  if (m.active && nv) sendState(sid, m.active, nv);
});
on('ezai:browser-bounds', (rawSid, r) => {
  const sid = String(rawSid);
  const m = metas.get(sid);
  if (!m) return;
  m.rect = stageRect(r);
  if (m.rect)
    for (const [other, om] of metas)
      if (other !== sid) {
        om.rect = null;
        layout(other);
      } // one visible stage at a time
  layout(sid);
});
handle('ezai:browser-nav', async (sid, action, url) => {
  const m = metas.get(String(sid));
  const v = m?.active ? views.get(key(String(sid), m.active)) : null;
  if (!v) return;
  const wc = v.webContents,
    h = wc.navigationHistory;
  if (action === 'go') await wc.loadURL(normUrl(url)).catch(() => {});
  else if (action === 'back' && h.canGoBack()) h.goBack();
  else if (action === 'forward' && h.canGoForward()) h.goForward();
  else if (action === 'reload') wc.reload();
});
handle('ezai:browser-close', (rawSid) => {
  const sid = String(rawSid);
  const m = metas.get(sid);
  for (const id of m?.order ?? []) {
    const k = key(sid, id),
      v = views.get(k);
    if (v) {
      views.delete(k);
      destroyView(v);
    }
  }
  metas.delete(sid);
  saved.sessions.delete(sid);
  storeSoon();
});
// the web app names the sessions that exist; the saved tabs of the others go
on('ezai:browser-keep', (ids) => {
  if (!Array.isArray(ids)) return;
  const keep = new Set(ids.map(String));
  for (const sid of [...saved.sessions.keys()]) if (!keep.has(sid)) saved.sessions.delete(sid);
  storeSoon();
});

const MAC = process.platform === 'darwin';
/** @type {(p: Promise<unknown>, ms: number) => Promise<unknown>} */
const within = (p, ms) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
let cookiesSaved = false;
/** What has to be on disk before the process ends: the tabs, and the session cookies Chromium keeps in memory only. */
async function saveForRestart() {
  storeTabs();
  if (cookiesSaved || !app.isReady()) return;
  cookiesSaved = true;
  const write = (/** @type {string} */ text) => writePrivate(COOKIES_FILE, text);
  await within(saveSessionCookies(session.fromPartition(BROWSER_PARTITION).cookies, write, Date.now()), 3000);
}
let relaunching = false;
// only a new process runs updated main and preload code
on('ezai:relaunch', () => {
  if (relaunching) return;
  relaunching = true;
  saveForRestart().finally(async () => {
    // app.exit skips Chromium's shutdown, which is what writes the last cookie and localStorage changes to disk.
    // app.quit would not do: an unsaved editor's beforeunload cancels it, and the update would never finish.
    for (const ses of [session.defaultSession, session.fromPartition(BROWSER_PARTITION)]) {
      ses.flushStorageData();
      await within(ses.cookies.flushStore(), 3000);
    }
    app.relaunch();
    app.exit(0);
  });
});
on('ezai:window', (action) => {
  if (!win) return;
  if (action === 'close') win.close();
  else if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
});

/**
 * Other schemes (file:, app protocols) are dropped.
 * @param {string} url
 */
function openExternal(url) {
  if (isExternalUrl(url)) shell.openExternal(url).catch(() => {});
}

/** Tests run the app with no window on screen, no Dock icon and no focus taken. */
const HIDDEN = process.env.EZAI_DESKTOP_HIDDEN === '1';

function createWindow() {
  win = new BrowserWindow({
    ...(HIDDEN ? { show: false, focusable: false } : {}),
    width: 1500,
    height: 940,
    minWidth: 900,
    minHeight: 600,
    title: 'ezAI',
    backgroundColor: '#1b1c20',
    icon: join(__dirname, 'assets', 'icon.png'),
    // on macOS the web app draws its own close and full-screen buttons in the rail
    ...(MAC ? { titleBarStyle: 'hidden' } : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: MAC ? ['--ezai-own-chrome'] : [],
      // a hidden window keeps painting and running timers, so tests behave as on screen
      ...(HIDDEN ? { backgroundThrottling: false } : {}),
    },
  });
  if (MAC) win.setWindowButtonVisibility(false);
  const t = token();
  const frame = win;
  let refused = '';
  loadApp(
    async () => {
      // another user's process on the port would get the token, and its page the app's bridge
      refused = (t && (await tokenRefusal(DAEMON))) || '';
      if (refused) throw new Error(refused);
      await frame.loadURL(appAddress(DAEMON, saved.route, t));
    },
    async () => {
      if (frame.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(frame, {
        type: 'error',
        message: refused || `The ezAI daemon is not reachable at ${DAEMON}.`,
        detail: 'Start it with: ezai service install (or ezai start).',
        buttons: ['Try again', 'Quit'],
        defaultId: 0,
        cancelId: 1,
      });
      return response === 0 && !frame.isDestroyed();
    },
  ).then((loaded) => {
    // a window without the app in it has nothing to offer
    if (!loaded && !frame.isDestroyed()) app.quit();
  });
  // links out of the app open in the default browser; the app stays on the daemon origin
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  // this window has the preload bridge, so only the daemon's own pages may load in it, redirects included
  /** @type {(e: Electron.Event, url: string) => void} */
  const stayOnDaemon = (e, url) => {
    if (isAppUrl(url, DAEMON)) return;
    e.preventDefault();
    openExternal(url);
  };
  win.webContents.on('will-navigate', stayOnDaemon);
  // the next start opens the page shown last, and with it the session whose browser tabs come back
  win.webContents.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    const route = isMainFrame ? routeOf(url, DAEMON) : null;
    if (route === null || route === saved.route) return;
    saved.route = route;
    storeSoon();
  });
  win.webContents.on('will-redirect', (e, url, _isInPlace, isMainFrame) => {
    if (isMainFrame) stayOnDaemon(e, url);
  });
  // a reload throws the web layout away: hide every native view until the page lays its panel out again
  win.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    for (const [sid, m] of metas) {
      m.rect = null;
      layout(sid);
    }
  });
  win.on('closed', () => {
    win = null;
    // the views outlive the window: their pages and CDP targets would keep running
    for (const v of views.values()) destroyView(v);
    views.clear();
    metas.clear();
  });
}

const ICON = join(__dirname, 'assets', 'icon.png');
/**
 * Electron grants a page every permission unless someone answers.
 * @param {Electron.Session} ses
 * @param {'app' | 'browser'} target
 */
function guardPermissions(ses, target) {
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(allowPermission(target, permission, details.requestingUrl, DAEMON));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => allowPermission(target, permission, origin, DAEMON));
}

app.on('second-instance', () => {
  if (!win || HIDDEN) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});
app.whenReady().then(async () => {
  if (!FIRST) return; // quitting; the first instance shows itself
  if (HIDDEN && MAC) app.setActivationPolicy('accessory');
  else if (process.platform === 'darwin') app.dock?.setIcon(nativeImage.createFromPath(ICON));
  guardPermissions(session.defaultSession, 'app');
  const browserSession = session.fromPartition(BROWSER_PARTITION);
  guardPermissions(browserSession, 'browser');
  browserSession.webRequest.onBeforeSendHeaders((details, callback) => callback({ cancel: isPreload(details.requestHeaders) }));
  // before any view loads, so the first requests carry them
  const read = () => readOrEmpty(COOKIES_FILE);
  const remove = () => rmSync(COOKIES_FILE, { force: true });
  await within(restoreSessionCookies(browserSession.cookies, read, remove, Date.now()), 5000);
  createWindow();
});
let readyToQuit = false;
app.on('will-quit', (e) => {
  if (readyToQuit || !FIRST) return;
  e.preventDefault();
  saveForRestart().finally(() => {
    readyToQuit = true;
    app.quit();
  });
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (!win) createWindow();
});
