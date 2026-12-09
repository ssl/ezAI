// What a reload must not lose, kept in localStorage: unsent message text, sent prompts for the arrow keys, unsaved file text,
// open file tabs and the side pane of each session.

const DRAFT_KEY = 'ez.draft.';
const TABS_KEY = 'ez.files.';
const PANE_KEY = 'ez.pane.';
const MESSAGE_KEY = 'ez.message.';
const HISTORY_KEY = 'ez.prompt-history';
/** How many sent prompts the arrow keys go back through. */
const HISTORY_MAX = 50;

/**
 * Text typed into a message field and not sent yet; `key` is a session id, or 'new' for the new-session screen.
 * @param {string} key
 * @returns {string}
 */
export function readMessageDraft(key) {
  const kept = read(MESSAGE_KEY + key);
  return typeof kept === 'string' ? kept : '';
}

/**
 * @param {string} key
 * @param {string} text an empty or blank text removes the draft
 */
export function writeMessageDraft(key, text) {
  write(MESSAGE_KEY + key, text.trim() ? text : null);
}

/**
 * Sent prompts, oldest first.
 * @returns {string[]}
 */
export function readPromptHistory() {
  const kept = read(HISTORY_KEY);
  return Array.isArray(kept) ? kept.filter((x) => typeof x === 'string') : [];
}

/**
 * Moves `text` to the end when it was sent before.
 * @param {string} text
 */
export function pushPromptHistory(text) {
  write(HISTORY_KEY, [...readPromptHistory().filter((x) => x !== text), text].slice(-HISTORY_MAX));
}

/** @param {string} sid */
export const paneKey = (sid) => PANE_KEY + sid;

/**
 * Unsaved text of a file, with the mtime of the version it was typed over.
 * @typedef {{ text: string, mtime: string }} Draft
 */
/**
 * `active` is the tab on show, or null.
 * @typedef {{ paths: string[], active: string | null }} FileTabs
 */

/**
 * @param {string} key
 * @returns {unknown} null when there is nothing readable
 */
function read(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * @param {string} key
 * @param {unknown} value null removes the key
 * @returns {boolean} false when the browser did not keep it
 */
function write(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false; // private mode, or no room left
  }
}

/**
 * @param {string} path
 * @returns {Draft | null}
 */
export function readDraft(path) {
  const kept = read(DRAFT_KEY + path);
  if (typeof kept !== 'object' || kept === null || !('text' in kept) || !('mtime' in kept)) return null;
  return typeof kept.text === 'string' && typeof kept.mtime === 'string' ? { text: kept.text, mtime: kept.mtime } : null;
}

/**
 * @param {string} path
 * @param {Draft} draft
 * @returns {boolean} false when the browser did not keep it
 */
export const writeDraft = (path, draft) => write(DRAFT_KEY + path, { text: draft.text, mtime: draft.mtime });

/** @param {string} path */
export const clearDraft = (path) => void write(DRAFT_KEY + path, null);

/**
 * @param {string} sid
 * @returns {FileTabs}
 */
export function readTabs(sid) {
  const kept = read(TABS_KEY + sid);
  if (typeof kept !== 'object' || kept === null || !('paths' in kept) || !Array.isArray(kept.paths)) return { paths: [], active: null };
  const paths = [...new Set(kept.paths.filter((p) => typeof p === 'string' && p))];
  const active = 'active' in kept && typeof kept.active === 'string' && paths.includes(kept.active) ? kept.active : null;
  return { paths, active };
}

/**
 * @param {string} sid
 * @param {FileTabs} tabs
 */
export const writeTabs = (sid, tabs) => void write(TABS_KEY + sid, tabs.paths.length ? { paths: tabs.paths, active: tabs.active } : null);

/** @param {string} sid */
function pathsElsewhere(sid) {
  /** @type {Set<string>} */
  const paths = new Set();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(TABS_KEY) || key === TABS_KEY + sid) continue;
      for (const path of readTabs(key.slice(TABS_KEY.length)).paths) paths.add(path);
    }
  } catch {}
  return paths;
}

/**
 * A draft stays when another session still has that file open.
 * @param {string} sid
 */
export function forgetSession(sid) {
  const elsewhere = pathsElsewhere(sid);
  for (const path of readTabs(sid).paths) if (!elsewhere.has(path)) clearDraft(path);
  write(TABS_KEY + sid, null);
  write(paneKey(sid), null);
  write(MESSAGE_KEY + sid, null);
}
