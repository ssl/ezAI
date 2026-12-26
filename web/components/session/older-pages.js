// A long history arrives a page at a time: the newest with the session, older ones as the reader scrolls up.
import { h, t } from '../../core/ui.js';

/** Messages drawn at once when a session opens: a screen full. The rest of the page follows right after the first paint. */
export const FIRST = 8;
const STEP = 14;
/** Between those steps: somebody clicking through sessions gets the next one first. */
const REST_MS = 80;

/** Messages per page: enough to fill a screen many times over, few enough to draw in a frame. */
export const PAGE = 50;

/**
 * What `sessions.get` asks for: the first time the newest page; after a reconnect everything from the oldest message
 * shown on, so the same rows come back and the reader stays where they were.
 * @param {string} id
 * @param {string | null} oldest
 */
export const windowParams = (id, oldest) => ({
  id,
  ...(oldest ? { from: oldest } : { limit: PAGE }),
  imageRefs: true,
  trim: true,
});

/**
 * Starts fetching when the top is less than a screen away, so the reader rarely has to wait for it.
 * @param {{ scrollTop: number, scrollHeight: number, clientHeight: number }} el
 */
export const nearTop = (el) => el.scrollTop < Math.max(400, el.clientHeight);

/**
 * @typedef {object} OlderPagesOptions
 * @property {Client} client
 * @property {string} id
 * @property {HTMLElement} messages
 * @property {import('./transcript.js').Transcript} transcript
 * @property {(change: () => void, above?: Element | null) => void} keep
 */

/** @param {OlderPagesOptions} options */
export function createOlderPages({ client, id, messages, transcript, keep }) {
  /** The oldest message shown. @type {string | null} */
  let oldest = null;
  let more = false;
  let fetched = false;
  let failed = false;
  /** Counts the (re)loads of the history, so a page that arrives after one is dropped. */
  let generation = 0;
  /** @type {Promise<void> | null} */
  let busy = null;
  let disposed = false;
  /** Messages that are here but not drawn yet, oldest first. @type {SessionMessage[]} */
  let rest = [];
  /** @type {ReturnType<typeof setTimeout> | null} */
  let drawing = null;

  const row = h('div', { 'data-part': 'history-more', role: 'status' });
  function paint() {
    if (failed)
      row.replaceChildren(
        h('span', {}, t('session.older.failed')),
        h(
          'button',
          {
            type: 'button',
            class: 'ez-btn',
            onclick: () => {
              failed = false;
              older();
            },
          },
          t('common.retry'),
        ),
      );
    else row.replaceChildren(h('span', { class: 'ez-spin', 'aria-hidden': 'true' }), h('span', {}, t('session.older.loading')));
  }

  /** Draws the newest `n` of what is here above what is shown. @param {number} n */
  function drawRest(n) {
    const page = rest.splice(-n);
    if (!page.length) return;
    keep(() => {
      const rows = transcript.older(page);
      row.after(...rows, ...(more || rest.length ? [] : transcript.unpark()));
      row.hidden = rest.length > 0;
      if (!more && !rest.length) row.remove();
    }, row);
  }
  /** A few at a time with the browser free to paint and take a click in between. */
  function drawOn() {
    drawing = setTimeout(() => {
      drawing = null;
      if (disposed) return;
      drawRest(STEP);
      if (rest.length) drawOn();
      else fill();
    }, REST_MS);
  }

  /** @param {boolean} all */
  async function fetchPage(all) {
    const at = generation;
    const before = oldest;
    if (!before) return;
    failed = false;
    paint();
    /** @type {MessagePage} */
    let page;
    try {
      page = await client.request('sessions.messages', { id, before, imageRefs: true, trim: true, ...(all ? {} : { limit: PAGE }) });
    } catch {
      if (at !== generation || disposed) return;
      failed = true;
      paint();
      return;
    }
    if (at !== generation || disposed) return;
    messages.setAttribute('aria-busy', 'true'); // a screen reader need not read out a page of history
    keep(() => {
      fetched = true;
      const rows = transcript.older(page.messages);
      oldest = page.messages[0]?.id ?? oldest;
      more = page.hasMore && page.messages.length > 0;
      row.after(...rows, ...(more ? [] : transcript.unpark()));
      if (!more) row.remove();
    }, row);
    messages.removeAttribute('aria-busy');
    if (!all) fill();
  }

  /**
   * Fetches the next older page, or with `all` everything that is left; resolves when it is drawn.
   * @param {boolean} [all]
   * @returns {Promise<void>}
   */
  function older(all = false) {
    if (rest.length) drawRest(all ? rest.length : STEP);
    if (!more || disposed) return Promise.resolve();
    if (busy) return all ? busy.then(() => older(true)) : busy;
    const p = fetchPage(all).finally(() => {
      if (busy === p) busy = null;
    });
    busy = p;
    return p;
  }

  /** A history shorter than the screen cannot be scrolled up, so it fills itself. */
  function fill() {
    if (more && !rest.length && !failed && nearTop(messages)) older();
  }

  messages.addEventListener('scroll', () => {
    if (!failed && nearTop(messages)) older();
  });

  return {
    /**
     * After the history was drawn anew: where it starts and whether there is more before that.
     * @param {MessagePage} page
     * @param {SessionMessage[]} [undrawn] the start of the page, still to be drawn
     */
    reset(page, undrawn = []) {
      generation += 1;
      if (drawing) clearTimeout(drawing);
      drawing = null;
      rest = [...undrawn];
      busy = null;
      failed = false;
      oldest = page.messages[0]?.id ?? null;
      more = page.hasMore && !!oldest;
      row.hidden = rest.length > 0;
      if (more || rest.length) {
        paint();
        messages.prepend(row);
        if (rest.length) drawOn();
      } else {
        row.remove();
        messages.prepend(...transcript.unpark());
      }
    },
    oldest: () => oldest,
    /** The reader went further back than the first page. */
    drew: () => fetched,
    fill,
    older,
    /** Everything that is not shown yet, for what needs the whole conversation on screen (find in page). */
    all: () => older(true),
    dispose() {
      disposed = true;
      if (drawing) clearTimeout(drawing);
    },
  };
}
