// Exposes window.ezaiDesktop to the web app inside the desktop app.
const { contextBridge, ipcRenderer } = require('electron');

// Every message to or from main.cjs goes through these three, typed by the channel maps in web/types/globals.d.ts.
/**
 * @template {keyof EzaiInvokeChannels} C
 * @param {C} channel
 * @param {Parameters<EzaiInvokeChannels[C]>} args
 * @returns {Promise<ReturnType<EzaiInvokeChannels[C]>>}
 */
const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
/**
 * @template {keyof EzaiSendChannels} C
 * @param {C} channel
 * @param {Parameters<EzaiSendChannels[C]>} args
 */
const send = (channel, ...args) => ipcRenderer.send(channel, ...args);
/**
 * @template {keyof EzaiPushChannels} C
 * @param {C} channel
 * @param {(payload: EzaiPushChannels[C]) => void} fn
 * @returns {() => void} stops listening
 */
function listen(channel, fn) {
  /** @type {(event: Electron.IpcRendererEvent, payload: EzaiPushChannels[C]) => void} */
  const h = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, h);
  return () => {
    ipcRenderer.removeListener(channel, h);
  };
}

/** @type {EzaiDesktop} */
const bridge = {
  version: 1,
  /** Set when the window has no title bar (macOS): the web app then draws the close and full-screen buttons. */
  window: process.argv.includes('--ezai-own-chrome')
    ? {
        close: () => send('ezai:window', 'close'),
        fullscreen: () => send('ezai:window', 'fullscreen'),
      }
    : null,
  relaunch: () => send('ezai:relaunch'),
  /** macOS only: the system's own dictation, typing into the field that has the focus. */
  dictate: process.platform === 'darwin' ? (stop) => invoke('ezai:dictate', stop === true) : undefined,
  browser: {
    /** Creates or reuses the native view of a tab, by default the active one. */
    attach: (sid, tabId) => invoke('ezai:browser-attach', String(sid), tabId == null ? undefined : String(tabId)),
    /** null hides the session's views. */
    bounds: (sid, rect) => send('ezai:browser-bounds', String(sid), rect),
    nav: (sid, action, url) => invoke('ezai:browser-nav', String(sid), String(action), url == null ? undefined : String(url)),
    tabs: (sid) => invoke('ezai:browser-tabs', String(sid)),
    newTab: (sid, url, tabId) =>
      invoke('ezai:browser-new-tab', String(sid), url == null ? undefined : String(url), tabId == null ? undefined : String(tabId)),
    activate: (sid, tabId) => invoke('ezai:browser-activate', String(sid), String(tabId)),
    closeTab: (sid, tabId) => invoke('ezai:browser-close-tab', String(sid), String(tabId)),
    login: (sid) => invoke('ezai:browser-login', String(sid)),
    endLogin: (ok) => invoke('ezai:browser-login-end', ok === true),
    close: (sid) => invoke('ezai:browser-close', String(sid)),
    keep: (sids) => send('ezai:browser-keep', Array.from(sids, String)),
    answerDialog: (sid, tabId, id, accept) => invoke('ezai:browser-dialog', String(sid), String(tabId), Number(id), accept === true),
    onTabs: (fn) => listen('ezai:browser-tabs', fn),
    onState: (fn) => listen('ezai:browser-state', fn),
  },
};

contextBridge.exposeInMainWorld('ezaiDesktop', bridge);
