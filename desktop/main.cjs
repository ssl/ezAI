// The web app in an Electron window, plus a browser view per session tab in the side panel.
// The daemon drives those views with Playwright over CDP on 127.0.0.1.
const { app, BrowserWindow, WebContentsView, ipcMain, shell, dialog, nativeImage, session } = require('electron');
const { readFileSync } = require('node:fs');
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
      return { id, url: wc && !wc.isDestroyed() ? wc.getURL() : '', title: wc && !wc.isDestroyed() ? wc.getTitle() : '' };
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
  push('ezai:browser-tabs', { sid, ...tabsOf(sid) });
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
    const r = id === m.active ? m.rect : null;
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
 * @returns {WebContentsView}
 */
function viewFor(sid, tabId) {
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
  win.contentView.addChildView(v);
  views.set(key(sid, tabId), v);
  const m = metaOf(sid);
  if (!m.order.includes(tabId)) m.order.push(tabId);
  if (!m.active) m.active = tabId;
  wc.loadURL('about:blank');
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
  const v = viewFor(sid, id);
  m.active = id;
  if (url) v.webContents.loadURL(normUrl(url)).catch(() => {});
  layout(sid);
  sendTabs(sid);
  return id;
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
    if (!was) dbg.detach();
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
  const m = metaOf(sid);
  const id = tabId ? String(tabId) : m.active || (m.order[0] ?? `t${++m.seq}`);
  const v = viewFor(sid, id);
  layout(sid);
  sendState(sid, id, v);
  return { tabId: id, targetId: await targetIdOf(v.webContents), cdpPort: CDP_PORT, ...tabsOf(sid) };
});
handle('ezai:browser-tabs', (sid) => tabsOf(String(sid)));
handle('ezai:browser-new-tab', (sid, url, tabId) => openTab(String(sid), url ? String(url) : '', tabId ? String(tabId) : undefined));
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
});

const MAC = process.platform === 'darwin';
// only a new process runs updated main and preload code
on('ezai:relaunch', () => {
  app.relaunch();
  app.exit(0);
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

function createWindow() {
  win = new BrowserWindow({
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
    },
  });
  if (MAC) win.setWindowButtonVisibility(false);
  const t = token();
  const frame = win;
  loadApp(
    () => frame.loadURL(`${DAEMON}/${t ? `#token=${encodeURIComponent(t)}` : ''}`),
    async () => {
      if (frame.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(frame, {
        type: 'error',
        message: `The ezAI daemon is not reachable at ${DAEMON}.`,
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
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});
app.whenReady().then(() => {
  if (!FIRST) return; // quitting; the first instance shows itself
  if (process.platform === 'darwin') app.dock?.setIcon(nativeImage.createFromPath(ICON));
  guardPermissions(session.defaultSession, 'app');
  const browserSession = session.fromPartition(BROWSER_PARTITION);
  guardPermissions(browserSession, 'browser');
  browserSession.webRequest.onBeforeSendHeaders((details, callback) => callback({ cancel: isPreload(details.requestHeaders) }));
  createWindow();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (!win) createWindow();
});
