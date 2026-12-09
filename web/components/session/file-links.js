// Clicking a file path in the chat opens it in the side pane: text in the editor, a page or picture as a preview.
import { t } from '../../core/ui.js';
import { errMsg } from './util.js';

const MAX_DIRS = 40;
/**
 * @param {unknown} e
 * @returns {string | number | undefined} a daemon code, or 'no_cwd' from here
 */
const codeOf = (e) => /** @type {RequestError | null | undefined} */ (e)?.code;
/** @param {unknown} e */
const missing = (e) => codeOf(e) === 'not_found' || codeOf(e) === 'forbidden';

/**
 * @typedef {object} FileLinksOptions
 * @property {Client} client
 * @property {HTMLElement} messages
 * @property {() => string | null | undefined} cwd
 * @property {(file: OpResults['files.resolve']) => void | Promise<void>} show
 * @property {(text: string, tone?: string) => void} notice
 */

/** @param {FileLinksOptions} options */
export function createFileLinks({ client, messages, cwd, show, notice }) {
  // Claude often names files relative to a folder the session was not started in, so the folders of files it touched are tried too
  /** @type {string[]} */
  const seenDirs = [];

  /**
   * The folders of newer calls are tried first, so those of an older page go after the ones already known.
   * @param {unknown} toolInput
   * @param {boolean} [older]
   */
  function noteDirs(toolInput, older = false) {
    if (!toolInput || typeof toolInput !== 'object') return;
    const input = /** @type {Record<string, unknown>} */ (toolInput);
    const file = input.file_path ?? input.path ?? input.notebook_path;
    if (typeof file !== 'string' || !file.startsWith('/')) return;
    const parts = file.split('/').filter(Boolean).slice(0, -1);
    for (let n = parts.length; n >= 2; n -= 1) {
      const dir = `/${parts.slice(0, n).join('/')}`;
      const at = seenDirs.indexOf(dir);
      if (older) {
        if (at < 0) seenDirs.push(dir);
        continue;
      }
      if (at >= 0) seenDirs.splice(at, 1);
      seenDirs.unshift(dir);
    }
    seenDirs.length = Math.min(seenDirs.length, MAX_DIRS);
  }

  /** @param {{ path: string, cwd?: string }} params */
  const resolve = (params) => client.request('files.resolve', params);

  /** @param {string} path */
  async function locate(path) {
    if (path.startsWith('/') || path.startsWith('~/')) return resolve({ path });
    const rel = path.replace(/^\.\//, '');
    const base = cwd();
    try {
      return await resolve({ path: rel, ...(base ? { cwd: base } : {}) }); // the daemon searches around the roots
    } catch (e) {
      if (!missing(e)) throw e;
    }
    const bases = [...new Set((base ? [base, ...seenDirs] : seenDirs).map((b) => b.replace(/\/$/, '')))];
    /** @type {unknown} */
    let last = null;
    for (const b of bases) {
      try {
        return await resolve({ path: `${b}/${rel}` });
      } catch (e) {
        last = e;
        if (!missing(e)) throw e;
      }
    }
    throw last ?? Object.assign(new Error('no folder'), { code: 'no_cwd' });
  }

  /** @param {string} path */
  async function open(path) {
    try {
      await show(await locate(path));
    } catch (e) {
      const text =
        codeOf(e) === 'forbidden'
          ? t('session.file.outside', { path })
          : missing(e)
            ? t('session.file.missing', { path })
            : codeOf(e) === 'no_cwd'
              ? t('session.file.noCwd')
              : errMsg(e);
      notice(text, 'warning');
    }
  }

  /** @param {Event} e */
  const linkOf = (e) => {
    const link = e.target instanceof Element ? /** @type {HTMLElement | null} */ (e.target.closest('[data-file]')) : null;
    return link && messages.contains(link) ? link : null;
  };
  messages.addEventListener('click', (e) => {
    const link = linkOf(e);
    if (!link) return;
    e.preventDefault();
    open(link.dataset.file ?? '');
  });
  messages.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const link = linkOf(e);
    if (!link) return;
    e.preventDefault();
    open(link.dataset.file ?? '');
  });

  return { noteDirs };
}
