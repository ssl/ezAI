// What the desktop app keeps across a restart: the browser tabs of each session, the page the window showed, and the
// session cookies of the browser views. Kept free of Electron so node --test can check it.
const { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { MAX_TABS, isAppUrl } = require('./guards.cjs');

/** Sessions whose tabs are kept; the ones used last win. */
const MAX_SESSIONS = 50;
/** Tabs of a session nobody opened for this long are forgotten. */
const TABS_MAX_AGE = 30 * 24 * 3600_000;
/** An older cookie file is from a restart that never happened, and its logins stay gone. */
const COOKIES_MAX_AGE = 24 * 3600_000;
const MAX_URL = 8192;

/**
 * @typedef {{ id: string, url: string, title: string }} SavedTab
 * @typedef {{ tabs: SavedTab[], active: string | null, at: number }} SavedSession
 * @typedef {{ route: string | null, sessions: Map<string, SavedSession> }} SavedTabs
 */

/** @param {unknown} v */
const str = (v) => (typeof v === 'string' ? v : '');

/**
 * Only web pages come back; any other page (about:, a file, a page that failed) reopens as a blank tab.
 * @param {string} url
 */
function keptUrl(url) {
  return /^https?:\/\//i.test(url) && url.length <= MAX_URL ? url : '';
}

/**
 * The page of the app as a route such as `/s/abc`, without a token; null for any other page.
 * @param {string} url
 * @param {string} daemon
 */
function routeOf(url, daemon) {
  if (!isAppUrl(url, daemon)) return null;
  const [path = '', query] = new URL(url).hash.replace(/^#/, '').split('?');
  const params = new URLSearchParams(query ?? '');
  params.delete('token');
  const rest = params.toString();
  const route = `${path}${rest ? `?${rest}` : ''}`;
  return validRoute(route) ? route : null;
}

/** @param {unknown} route */
function validRoute(route) {
  return typeof route === 'string' && route.startsWith('/') && route.length <= 1024 && !route.includes('#');
}

/**
 * The address the window loads: the route it showed last, with the token in the hash where the web app takes it out.
 * @param {string} daemon
 * @param {string | null} route
 * @param {string} token
 */
function appAddress(daemon, route, token) {
  const r = validRoute(route) ? /** @type {string} */ (route) : '';
  if (!token) return `${daemon}/${r ? `#${r}` : ''}`;
  const t = `token=${encodeURIComponent(token)}`;
  if (!r) return `${daemon}/#${t}`;
  return `${daemon}/#${r}${r.includes('?') ? '&' : '?'}${t}`;
}

/**
 * The file as written by `serializeTabs`; anything malformed, too old or too much is dropped.
 * @param {string} text
 * @param {number} now
 * @returns {SavedTabs}
 */
function parseTabs(text, now) {
  /** @type {SavedTabs} */
  const out = { route: null, sessions: new Map() };
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return out;
  }
  if (typeof raw !== 'object' || raw === null) return out;
  if (validRoute(raw.route)) out.route = raw.route;
  const sessions = typeof raw.sessions === 'object' && raw.sessions !== null ? raw.sessions : {};
  /** @type {[string, SavedSession][]} */
  const list = [];
  for (const [sid, s] of Object.entries(sessions)) {
    if (!sid || sid.length > 64 || typeof s !== 'object' || s === null) continue;
    const at = Number(s.at);
    if (!Number.isFinite(at) || now - at > TABS_MAX_AGE) continue;
    /** @type {SavedTab[]} */
    const tabs = [];
    const seen = new Set();
    for (const t of Array.isArray(s.tabs) ? s.tabs : []) {
      const id = str(t?.id);
      if (!/^[\w-]{1,64}$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      tabs.push({ id, url: keptUrl(str(t.url)), title: str(t.title).slice(0, 500) });
      if (tabs.length >= MAX_TABS) break;
    }
    if (!tabs.length) continue;
    const active = tabs.some((t) => t.id === s.active) ? s.active : (tabs[0]?.id ?? null);
    list.push([sid, { tabs, active, at }]);
  }
  list.sort((a, b) => b[1].at - a[1].at);
  for (const [sid, s] of list.slice(0, MAX_SESSIONS)) out.sessions.set(sid, s);
  return out;
}

/** @param {SavedTabs} saved */
function serializeTabs(saved) {
  const sessions = [...saved.sessions].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_SESSIONS);
  return JSON.stringify({ v: 1, route: saved.route, sessions: Object.fromEntries(sessions) });
}

/**
 * A session's tabs as the panel has them now; null when it has none.
 * @param {EzaiBrowserTabs} live
 * @param {number} now
 * @returns {SavedSession | null}
 */
function sessionEntry(live, now) {
  const tabs = live.tabs.slice(0, MAX_TABS).map((t) => ({ id: t.id, url: keptUrl(t.url), title: t.title.slice(0, 500) }));
  if (!tabs.length) return null;
  const active = tabs.some((t) => t.id === live.active) ? live.active : (tabs[0]?.id ?? null);
  return { tabs, active, at: now };
}

/**
 * New tab ids continue after the restored ones, so none is handed out twice.
 * @param {string[]} ids
 */
function nextSeq(ids) {
  let n = 0;
  for (const id of ids) {
    const m = /^[a-z](\d+)$/.exec(id);
    if (m) n = Math.max(n, Number(m[1]));
  }
  return n;
}

/**
 * Written to a new file first, so a crash midway leaves the old one; owner-only from the start.
 * @param {string} path
 * @param {string} text
 */
function writePrivate(path, text) {
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** @param {string} path */
function readOrEmpty(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * @typedef {{ name: string, value: string, domain?: string, hostOnly?: boolean, path?: string, secure?: boolean,
 *   httpOnly?: boolean, session?: boolean, expirationDate?: number, sameSite?: string }} CookieLike
 * @typedef {{ url: string, name: string, value: string, domain?: string, path?: string, secure?: boolean,
 *   httpOnly?: boolean, sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict' }} CookieSet
 */

const SAME_SITE = new Set(['unspecified', 'no_restriction', 'lax', 'strict']);

/**
 * What `cookies.set` takes to make the same cookie again, still without an expiry so it stays a session cookie.
 * A host-only cookie is given no domain: with one it would become a cookie for every subdomain.
 * @param {CookieLike} c
 * @returns {CookieSet | null}
 */
function cookieToSet(c) {
  const host = str(c.domain).replace(/^\./, '');
  if (!host || typeof c.name !== 'string' || typeof c.value !== 'string') return null;
  const path = str(c.path) || '/';
  /** @type {CookieSet} */
  const out = { url: `${c.secure ? 'https' : 'http'}://${host}${path}`, name: c.name, value: c.value, path };
  if (!c.hostOnly) out.domain = str(c.domain);
  if (c.secure) out.secure = true;
  if (c.httpOnly) out.httpOnly = true;
  const ss = str(c.sameSite);
  if (SAME_SITE.has(ss)) out.sameSite = /** @type {CookieSet['sameSite']} */ (ss);
  return out;
}

/**
 * Chromium keeps cookies without an expiry in memory only, so a restart logs out of every site that set no
 * "remember me". Before quitting they are written to `file`.
 * @param {{ get(filter: object): Promise<CookieLike[]> }} cookies
 * @param {(text: string) => void} write
 * @param {number} now
 * @returns {Promise<number>} how many were written
 */
async function saveSessionCookies(cookies, write, now) {
  const list = (await cookies.get({})).filter((c) => c.session ?? c.expirationDate === undefined);
  const kept = list.map(cookieToSet).filter((c) => c !== null);
  if (!kept.length) return 0;
  write(JSON.stringify({ v: 1, at: now, cookies: kept }));
  return kept.length;
}

/**
 * Sets the cookies of a fresh file back, as session cookies. The file is removed whatever it holds.
 * @param {{ set(details: CookieSet): Promise<void> }} cookies
 * @param {() => string} read
 * @param {() => void} remove
 * @param {number} now
 * @returns {Promise<number>} how many were set
 */
async function restoreSessionCookies(cookies, read, remove, now) {
  const text = read();
  if (!text) return 0;
  remove();
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return 0;
  }
  const at = Number(raw?.at);
  if (!Number.isFinite(at) || at > now + 60_000 || now - at > COOKIES_MAX_AGE || !Array.isArray(raw.cookies)) return 0;
  let n = 0;
  for (const c of raw.cookies) {
    const d = cookieToSet({ ...c, domain: c?.domain ?? hostOf(c?.url), hostOnly: c?.domain === undefined });
    if (!d) continue;
    try {
      await cookies.set(d);
      n++;
    } catch {}
  }
  return n;
}

/** @param {unknown} url */
function hostOf(url) {
  try {
    return new URL(str(url)).hostname;
  } catch {
    return '';
  }
}

module.exports = {
  COOKIES_MAX_AGE,
  MAX_SESSIONS,
  TABS_MAX_AGE,
  appAddress,
  cookieToSet,
  keptUrl,
  nextSeq,
  parseTabs,
  readOrEmpty,
  restoreSessionCookies,
  routeOf,
  saveSessionCookies,
  serializeTabs,
  sessionEntry,
  writePrivate,
};
