// IPC from the web app. Channel names and reply types come from web/types/globals.d.ts.
// Arguments come from the renderer, so each handler gets them as unknown and checks them itself.
const { ipcMain } = require('electron');
const { activateTab, dropTab, normUrl, stageRect, startDictation } = require('./guards.cjs');

/**
 * `ipc`, `platform` and `sendAction` are Electron's own unless a test passes stand-ins.
 * @param {{ fromApp: (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean, tabs: ReturnType<typeof import('./tabs.cjs').createTabs>,
 *   dialogs: ReturnType<typeof import('./dialogs.cjs').createDialogs>, cdpPort: number,
 *   login: { start: (sid: string) => Promise<EzaiLoginResult>, end: (ok: boolean) => void }, relaunch: () => void,
 *   windowAction: (action: unknown) => void, sendAction: (action: string) => void,
 *   ipc?: Pick<Electron.IpcMain, 'handle' | 'on'>, platform?: string }} o
 */
function registerIpc({
  fromApp,
  tabs,
  dialogs,
  login,
  cdpPort,
  relaunch,
  windowAction,
  sendAction,
  ipc = ipcMain,
  platform = process.platform,
}) {
  /**
   * Registers a handler that only answers the app.
   * @template {keyof EzaiInvokeChannels} C
   * @param {C} channel
   * @param {(...args: EzaiUntrusted<EzaiInvokeChannels[C]>) => ReturnType<EzaiInvokeChannels[C]> | Promise<ReturnType<EzaiInvokeChannels[C]>>} fn
   */
  function handle(channel, fn) {
    ipc.handle(channel, (e, ...args) => {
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
    ipc.on(channel, (e, ...args) => {
      if (fromApp(e)) fn(.../** @type {EzaiUntrusted<EzaiSendChannels[C]>} */ (args));
    });
  }

  handle('ezai:browser-attach', async (rawSid, tabId) => {
    const sid = String(rawSid);
    tabs.restore(sid);
    const m = tabs.metaOf(sid);
    const id = tabId ? String(tabId) : m.active || (m.order[0] ?? `t${++m.seq}`);
    const v = tabs.viewFor(sid, id);
    tabs.layout(sid);
    tabs.sendState(sid, id, v);
    return { tabId: id, targetId: await tabs.targetIdOf(v.webContents), cdpPort, ...tabs.tabsOf(sid) };
  });
  handle('ezai:browser-tabs', (sid) => tabs.tabsOf(String(sid)));
  handle('ezai:browser-dialog', (sid, tabId, id, accept) => {
    const d = dialogs.get(String(sid), String(tabId));
    // a click meant for a dialog that is gone must not answer the next one
    if (d && d.id === id) d.answer(accept === true);
  });
  handle('ezai:browser-new-tab', (rawSid, url, tabId) => {
    const sid = String(rawSid);
    tabs.restore(sid);
    return tabs.open(sid, url ? String(url) : '', tabId ? String(tabId) : undefined);
  });
  handle('ezai:browser-activate', (rawSid, rawTabId) => {
    const sid = String(rawSid);
    const tabId = String(rawTabId);
    if (!activateTab(tabs.metas, sid, tabId)) return;
    tabs.layout(sid);
    const v = tabs.view(sid, tabId);
    if (v) tabs.sendState(sid, tabId, v);
  });
  handle('ezai:browser-close-tab', (rawSid, rawTabId) => {
    const sid = String(rawSid);
    const tabId = String(rawTabId);
    const m = dropTab(tabs.metas, sid, tabId);
    if (!m) return;
    tabs.drop(sid, tabId);
    tabs.layout(sid);
    tabs.sendTabs(sid);
    const nv = m.active ? tabs.view(sid, m.active) : null;
    if (m.active && nv) tabs.sendState(sid, m.active, nv);
  });
  on('ezai:browser-bounds', (rawSid, r) => {
    const sid = String(rawSid);
    const m = tabs.metas.get(sid);
    if (!m) return;
    m.rect = stageRect(r);
    if (m.rect)
      for (const [other, om] of tabs.metas)
        if (other !== sid) {
          om.rect = null;
          tabs.layout(other);
        } // one visible stage at a time
    tabs.layout(sid);
  });
  handle('ezai:browser-nav', async (sid, action, url) => {
    const m = tabs.metas.get(String(sid));
    const v = m?.active ? tabs.view(String(sid), m.active) : null;
    if (!v) return;
    const wc = v.webContents,
      h = wc.navigationHistory;
    if (action === 'go') await wc.loadURL(normUrl(url)).catch(() => {});
    else if (action === 'back' && h.canGoBack()) h.goBack();
    else if (action === 'forward' && h.canGoForward()) h.goForward();
    else if (action === 'reload') wc.reload();
  });
  handle('ezai:browser-login', (sid) => login.start(String(sid)));
  handle('ezai:browser-login-end', (ok) => login.end(ok === true));
  handle('ezai:browser-close', (sid) => tabs.closeSession(String(sid)));
  // the web app names the sessions that exist; the saved tabs of the others go
  on('ezai:browser-keep', (ids) => {
    if (!Array.isArray(ids)) return;
    const keep = new Set(ids.map(String));
    for (const sid of [...tabs.saved.sessions.keys()]) if (!keep.has(sid)) tabs.saved.sessions.delete(sid);
    tabs.storeSoon();
  });
  handle('ezai:dictate', (stop) => startDictation(platform, sendAction, stop === true));
  // only a new process runs updated main and preload code
  on('ezai:relaunch', relaunch);
  on('ezai:window', windowAction);
}

module.exports = { registerIpc };
