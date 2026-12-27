// The Electron app: the web app in a window, plus a browser view per session tab in the side panel (tabs.cjs).
// The daemon drives those views with Playwright over CDP on 127.0.0.1.
const { app, BrowserWindow, Menu, shell, dialog, nativeImage, powerMonitor, session } = require('electron');
const { readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { homedir } = require('node:os');
const { createDialogs } = require('./dialogs.cjs');
const { allowPermission, cdpSwitches, isAppFrame, isAppUrl, isExternalUrl, isPreload, loadApp, tokenFor } = require('./guards.cjs');
const { registerIpc } = require('./ipc.cjs');
const { chromePath, createLogin } = require('./login.cjs');
const { tokenRefusal } = require('./listener.cjs');
const { appAddress, readOrEmpty, restoreSessionCookies, routeOf, saveSessionCookies, writePrivate } = require('./restore.cjs');
const { createTabs } = require('./tabs.cjs');

const DAEMON = process.env.EZAI_URL || 'http://127.0.0.1:7777';
const CDP_PORT = Number(process.env.EZAI_DESKTOP_CDP_PORT || 9339);
const DICTATION_DELAY_MS = 250;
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
 * @template {keyof EzaiPushChannels} C
 * @param {C} channel
 * @param {EzaiPushChannels[C]} payload
 */
function push(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
const dialogs = createDialogs({
  onChange: (sid) => {
    tabs.layout(sid);
    tabs.sendTabs(sid);
  },
});
const tabs = createTabs({ window: () => win, push, dialogs, partition: BROWSER_PARTITION, file: TABS_FILE, first: FIRST });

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

const MAC = process.platform === 'darwin';
const ICON = join(__dirname, 'assets', 'icon.png');
/** @type {(p: Promise<unknown>, ms: number) => Promise<unknown>} */
const within = (p, ms) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
let cookiesSaved = false;
/** What has to be on disk before the process ends: the tabs, and the session cookies Chromium keeps in memory only. */
async function saveForRestart() {
  tabs.store();
  if (cookiesSaved || !app.isReady()) return;
  cookiesSaved = true;
  const write = (/** @type {string} */ text) => writePrivate(COOKIES_FILE, text);
  await within(saveSessionCookies(session.fromPartition(BROWSER_PARTITION).cookies, write, Date.now()), 3000);
}
let relaunching = false;
function relaunch() {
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
}
/** Tests run the app with no window on screen, no Dock icon and no focus taken. */
const HIDDEN = process.env.EZAI_DESKTOP_HIDDEN === '1';
const chrome = createLogin({
  chrome: () => process.env.EZAI_DESKTOP_CHROME || chromePath(process.platform, homedir()),
  profile: join(app.getPath('userData'), 'login-chrome'),
  ...(MAC ? { hosts: join(homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts') } : {}),
  args: HIDDEN ? ['--headless=new', '--use-mock-keychain'] : [],
});
/** Signs in to the page of the session's active tab in Chrome, and goes on there with the login. @param {string} sid */
async function signIn(sid) {
  const tabId = tabs.metas.get(sid)?.active;
  const from = tabId ? tabs.view(sid, tabId) : undefined;
  if (!tabId || !from) return 'failed';
  const got = await chrome.start(from.webContents.getURL());
  if (got.result !== 'done') return got.result;
  const { cookies } = session.fromPartition(BROWSER_PARTITION);
  for (const c of got.cookies) await cookies.set(c).catch(() => {});
  const view = tabs.view(sid, tabId);
  if (view) await view.webContents.loadURL(got.url).catch(() => {});
  if (!HIDDEN) win?.focus();
  return got.result;
}
registerIpc({
  fromApp,
  tabs,
  dialogs,
  login: { start: signIn, end: chrome.end },
  cdpPort: CDP_PORT,
  relaunch,
  // dictation types into the field the web app focused; macOS refuses with a beep until that focus has reached the window
  sendAction: (action) => {
    if (!win || win.isDestroyed()) return;
    if (action !== 'startDictation:') return void Menu.sendActionToFirstResponder(action);
    win.focus();
    win.webContents.focus();
    setTimeout(() => {
      if (win && !win.isDestroyed() && win.isFocused()) Menu.sendActionToFirstResponder(action);
    }, DICTATION_DELAY_MS);
  },
  windowAction: (action) => {
    if (!win) return;
    if (action === 'close') win.close();
    else if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
  },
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
    ...(HIDDEN ? { show: false, focusable: false } : {}),
    width: 1500,
    height: 940,
    minWidth: 900,
    minHeight: 600,
    title: 'ezAI',
    backgroundColor: '#1b1c20',
    icon: ICON,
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
  const tok = token();
  const frame = win;
  let refused = '';
  loadApp(
    async () => {
      // another user's process on the port would get the token, and its page the app's bridge
      refused = (tok && (await tokenRefusal(DAEMON))) || '';
      if (refused) throw new Error(refused);
      await frame.loadURL(appAddress(DAEMON, tabs.saved.route, tok));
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
    if (route === null || route === tabs.saved.route) return;
    tabs.saved.route = route;
    tabs.storeSoon();
  });
  win.webContents.on('will-redirect', (e, url, _isInPlace, isMainFrame) => {
    if (isMainFrame) stayOnDaemon(e, url);
  });
  // a reload throws the web layout away: hide every native view until the page lays its panel out again
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) tabs.hideAll();
  });
  win.on('closed', () => {
    win = null;
    tabs.closeAll();
  });
}

/**
 * Electron grants a page every permission unless someone answers.
 * @param {Electron.Session} ses
 * @param {'app' | 'browser'} target
 */
function guardPermissions(ses, target) {
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const media = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
    callback(allowPermission(target, permission, details.requestingUrl, DAEMON, media));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin, details) =>
    allowPermission(target, permission, origin, DAEMON, details.mediaType ? [details.mediaType] : []),
  );
}

app.on('second-instance', () => {
  if (!app.isReady()) return;
  // a closed window leaves the app running on macOS: `ezai desktop` opens a new one
  if (!win) return void createWindow();
  if (HIDDEN) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});
app.whenReady().then(async () => {
  if (!FIRST) return; // quitting; the first instance shows itself
  if (HIDDEN && MAC) app.setActivationPolicy('accessory');
  else if (MAC) app.dock?.setIcon(nativeImage.createFromPath(ICON));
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
app.on('will-quit', () => chrome.end(false));
app.on('will-quit', (e) => {
  if (readyToQuit || !FIRST) return;
  e.preventDefault();
  saveForRestart().finally(() => {
    readyToQuit = true;
    app.quit();
  });
});
// a logout or shutdown must end the app: one left behind in a gone session would hold the single-instance lock
powerMonitor.on('shutdown', () => {
  saveForRestart().finally(() => app.exit(0));
});
app.on('window-all-closed', () => {
  if (!MAC) app.quit();
});
app.on('activate', () => {
  if (!win) createWindow();
});
