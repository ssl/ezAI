// Decisions the main process takes about untrusted input (URLs, IPC arguments), kept free of Electron so node --test can check them.

/** Schemes the operating system may open for a link out of the app; file:, javascript: and app protocols are dropped. */
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * @param {string} url
 * @returns {URL | null}
 */
function parse(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * True when the URL may be handed to the default browser or mail client.
 * @param {string} url
 */
function isExternalUrl(url) {
  const u = parse(url);
  return !!u && EXTERNAL_PROTOCOLS.has(u.protocol);
}

/**
 * Compares origins: a prefix test would accept `http://127.0.0.1:7777@evil.example/`.
 * @param {string} url
 * @param {string} daemon
 */
function isAppUrl(url, daemon) {
  const u = parse(url);
  const d = parse(daemon);
  return !!u && !!d && d.origin !== 'null' && u.origin === d.origin;
}

/** `URL` keeps the brackets of an IPv6 address. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * A token given for this run goes to the daemon it was given for. The token in the home folder belongs to the daemon
 * on this machine and goes nowhere else, since `EZAI_URL` may point anywhere.
 * @param {string} daemon
 * @param {string | undefined} given `EZAI_TOKEN`
 * @param {() => string} readLocal reads the token in the home folder
 */
function tokenFor(daemon, given, readLocal) {
  if (given) return given;
  const d = parse(daemon);
  const local = !!d && (d.protocol === 'http:' || d.protocol === 'https:') && LOOPBACK_HOSTS.has(d.hostname);
  return local ? readLocal() : '';
}

/**
 * Loads the app; each time that fails, `again` says whether to try once more.
 * @param {() => Promise<unknown>} load
 * @param {() => Promise<boolean>} again
 * @returns {Promise<boolean>} whether the app is loaded
 */
async function loadApp(load, again) {
  for (;;) {
    try {
      await load();
      return true;
    } catch {
      if (!(await again())) return false;
    }
  }
}

/**
 * What the address bar loads for what was typed: a URL, a host, or a search.
 * @param {unknown} typed
 */
function normUrl(typed) {
  const s = String(typed || '').trim();
  if (/^(https?:\/\/|about:)/i.test(s)) return s;
  if (/^localhost(:\d+)?(\/.*)?$/i.test(s) || /^127\.0\.0\.1(:\d+)?(\/.*)?$/.test(s)) return `http://${s}`;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(s)) return `https://${s}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(s)}`;
}

/**
 * null when the value is not four finite numbers or the panel is hidden.
 * @param {unknown} value
 * @returns {{ x: number, y: number, width: number, height: number } | null}
 */
function stageRect(value) {
  if (typeof value !== 'object' || value === null) return null;
  const { x, y, width, height } = /** @type {Record<string, unknown>} */ (value);
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') return null;
  if (![x, y, width, height].every(Number.isFinite) || width < 2 || height < 2) return null;
  return { x, y, width, height };
}

/**
 * The part of Electron's WebFrameMain the check needs.
 * @typedef {{ url: string, parent: object | null }} SenderFrame
 */

/**
 * True for the top frame of the app window showing a page of the daemon. The window alone is not enough: a frame
 * inside it, or a page it was navigated to, is not the app. A frame that is already gone (null) is refused too.
 * @param {SenderFrame | null | undefined} frame
 * @param {string} daemon
 */
function isAppFrame(frame, daemon) {
  return !!frame && frame.parent === null && isAppUrl(frame.url, daemon);
}

/** The macOS actions behind Edit > Start Dictation; other systems have none Electron can send. */
const DICTATION_START = 'startDictation:';
const DICTATION_STOP = 'stopDictation:';

/**
 * Starts the dictation of the system, which types into the field that has the focus. macOS only: there it needs no
 * microphone permission for the page, since the system records and the text arrives as typing.
 * @param {string} platform
 * @param {(action: string) => void} sendAction Menu.sendActionToFirstResponder
 * @param {boolean} [stop] ends it instead
 * @returns {boolean} whether it was asked for
 */
function startDictation(platform, sendAction, stop = false) {
  if (platform !== 'darwin') return false;
  sendAction(stop ? DICTATION_STOP : DICTATION_START);
  return true;
}

/** What the web app itself uses: the copy buttons and the "turn finished" notifications. */
const APP_PERMISSIONS = new Set(['clipboard-sanitized-write', 'notifications']);
/** A site in a browser view may copy on a click, and nothing that reaches a device, the screen or the local network. */
const BROWSER_PERMISSIONS = new Set(['clipboard-sanitized-write']);

/**
 * Electron grants every permission when nobody answers, so both kinds of page go through here. The app window gets
 * what the web app uses, for the daemon's own pages only. Browser views get clipboard writes only: any site can be
 * open there and there is no prompt to ask the user with.
 * @param {'app' | 'browser'} target
 * @param {string} permission
 * @param {string} origin URL or origin of the page that asks
 * @param {string} daemon
 * @param {readonly string[]} [media] for `media`, what it wants: the app may record sound to turn into text, never video
 */
function allowPermission(target, permission, origin, daemon, media = []) {
  if (target !== 'app') return BROWSER_PERMISSIONS.has(permission);
  if (!isAppUrl(origin, daemon)) return false;
  if (permission === 'media') return media.length > 0 && media.every((m) => m === 'audio');
  return APP_PERMISSIONS.has(permission);
}

/**
 * `rect` is the last stage rectangle (null when hidden); `seq` numbers new tab ids.
 * @typedef {{ order: string[], active: string | null, rect: { x: number, y: number, width: number, height: number } | null, seq: number }} TabMeta
 */

/**
 * False for a session or tab that does not exist: ids come from the renderer, and asking about one must not create it.
 * @param {Map<string, TabMeta>} metas
 * @param {string} sid
 * @param {string} tabId
 */
function activateTab(metas, sid, tabId) {
  const m = metas.get(sid);
  if (!m?.order.includes(tabId)) return false;
  m.active = tabId;
  return true;
}

/**
 * The last remaining tab becomes active when the closed one was. Returns null for a session that does not exist.
 * @param {Map<string, TabMeta>} metas
 * @param {string} sid
 * @param {string} tabId
 * @returns {TabMeta | null}
 */
function dropTab(metas, sid, tabId) {
  const m = metas.get(sid);
  if (!m) return null;
  m.order = m.order.filter((id) => id !== tabId);
  if (m.active === tabId) m.active = m.order.at(-1) ?? null;
  return m;
}

/**
 * The debugging port has no login, so what may reach it is fixed here whatever the app was started with. It listens on
 * this machine only, and `remote-allow-origins` is removed: Chromium then refuses every WebSocket that carries an
 * `Origin` header, which is every one a web page opens, while the daemon sends none.
 * @param {number} port
 * @returns {{ set: [name: string, value: string][], remove: string[] }}
 */
function cdpSwitches(port) {
  return {
    set: [
      ['remote-debugging-port', String(port)],
      ['remote-debugging-address', '127.0.0.1'],
    ],
    remove: ['remote-allow-origins'],
  };
}

/** Stops a page that keeps opening windows. */
const MAX_TABS = 20;

/**
 * @param {TabMeta | undefined} meta
 */
function mayOpenTab(meta) {
  return (meta?.order.length ?? 0) < MAX_TABS;
}

/**
 * A request made ahead of a navigation (prefetch or prerender). Electron 45 does no speculative loading in views, so today
 * this only refuses `<link rel=prefetch>`; it keeps a later Electron from loading pages past the daemon's page check.
 * @param {Record<string, string | string[]>} headers
 */
function isPreload(headers) {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'sec-purpose' && String(value).trim().toLowerCase().startsWith('prefetch')) return true;
  }
  return false;
}

module.exports = {
  MAX_TABS,
  isPreload,
  isExternalUrl,
  isAppUrl,
  isAppFrame,
  allowPermission,
  loadApp,
  activateTab,
  cdpSwitches,
  dropTab,
  mayOpenTab,
  normUrl,
  stageRect,
  startDictation,
  tokenFor,
};
