// A page's alert or confirm in a browser view, shown in the side panel instead of a message box modal to the whole app.

/**
 * Electron's own events for these dialogs (lib/browser/api/web-contents.ts in Electron 45). They are private, so a new
 * Electron may rename or drop them.
 */
const DIALOG_EVENTS = ['-run-dialog', '-cancel-dialogs'];

/**
 * The private events Electron no longer listens to on a fresh webContents. Taking over only half of them could leave a
 * dialog in the panel that the page has long dropped, so any missing name means the app keeps Electron's message box.
 * @param {Pick<NodeJS.EventEmitter, 'listenerCount'>} wc
 * @returns {string[]}
 */
function missingDialogEvents(wc) {
  return DIALOG_EVENTS.filter((name) => wc.listenerCount(name) < 1);
}

/** @typedef {import('electron').WebContents} WebContents */
/** @typedef {EzaiBrowserDialog & { answer(accept: boolean): void }} OpenDialog */

/**
 * @param {{ onChange: (sid: string) => void, log?: (text: string) => void, version?: string }} o
 *   `onChange` runs when a session's dialog comes or goes
 */
function createDialogs({ onChange, log = (text) => console.warn(text), version = String(process.versions.electron) }) {
  /** @type {Map<string, OpenDialog>} by `${sid}:${tabId}` */
  const open = new Map();
  /** Views whose debugger stays attached, to hear when someone else answered a dialog. @type {WeakSet<WebContents>} */
  const following = new WeakSet();
  let seq = 0;
  let warned = false;
  /** @type {(sid: string, tabId: string) => string} */
  const key = (sid, tabId) => `${sid}:${tabId}`;

  /**
   * The daemon may answer a dialog over CDP while the panel shows it; the panel then lets it go.
   * @param {WebContents} wc
   * @param {() => void} closed
   */
  function follow(wc, closed) {
    if (following.has(wc) || wc.isDestroyed()) return;
    const dbg = wc.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
    } catch {
      return;
    }
    following.add(wc);
    dbg.on('message', (_e, /** @type {string} */ method) => {
      if (method === 'Page.javascriptDialogClosed') closed();
    });
    dbg.on('detach', () => following.delete(wc));
    dbg.sendCommand('Page.enable').catch(() => {});
  }

  /**
   * Replaces Electron's listener, the one that opens the message box. prompt() throws in Electron's pages, and a
   * leave-page dialog is answered by Electron itself (the page stays), so neither ever shows.
   * @param {string} sid
   * @param {string} tabId
   * @param {WebContents} wc
   * @returns {boolean} false when Electron's message box stays
   */
  function takeOver(sid, tabId, wc) {
    const events = /** @type {NodeJS.EventEmitter} */ (/** @type {unknown} */ (wc));
    const missing = missingDialogEvents(events);
    if (missing.length) {
      if (!warned) log(`ezAI: Electron ${version} no longer has ${missing.join(', ')}; page dialogs use Electron's own message box`);
      warned = true;
      return false;
    }
    const k = key(sid, tabId);
    const done = () => {
      if (open.delete(k)) onChange(sid);
    };
    events.removeAllListeners('-run-dialog');
    events.on(
      '-run-dialog',
      /** @type {(info: { frame?: { origin?: string } | null, dialogType: string, messageText: string }, callback: (ok: boolean, text: string) => void) => void} */
      (info, callback) => {
        open.get(k)?.answer(false);
        open.set(k, {
          id: ++seq,
          type: info.dialogType === 'confirm' ? 'confirm' : 'alert',
          message: String(info.messageText ?? '').slice(0, 10_000),
          origin: String(info.frame?.origin ?? ''),
          answer: (ok) => {
            done();
            if (!wc.isDestroyed()) callback(ok, '');
          },
        });
        follow(wc, done);
        onChange(sid);
      },
    );
    events.on('-cancel-dialogs', done);
    wc.once('destroyed', () => open.delete(k));
    return true;
  }

  return {
    takeOver,
    /** @type {(sid: string, tabId: string) => OpenDialog | undefined} */
    get: (sid, tabId) => open.get(key(sid, tabId)),
    /** @type {(sid: string, tabId: string) => boolean} */
    has: (sid, tabId) => open.has(key(sid, tabId)),
    /** @type {(wc: WebContents) => boolean} */
    isFollowed: (wc) => following.has(wc),
  };
}

module.exports = { DIALOG_EVENTS, createDialogs, missingDialogEvents };
