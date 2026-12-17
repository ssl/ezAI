// Session events wait while the history loads and replay in order after, so none lands on a screen about to be replaced.

const EVENTS = /** @type {const} */ ([
  'session.updated',
  'session.message',
  'session.delta',
  'session.tool',
  'session.compacting',
  'session.approval',
  'session.usage',
  'session.error',
  'session.task',
  'session.process',
  'session.goal',
  'session.history',
]);

/**
 * @typedef {(typeof EVENTS)[number]} SessionEvent
 * @typedef {{ [K in SessionEvent]: (e: ClientEvents[K]) => void }} SessionHandlers
 */

/**
 * Starts listening at once, holding the events back until `release()`.
 * @param {Client} client
 * @param {string} id events about other sessions are dropped
 * @param {SessionHandlers} handlers
 */
export function createEventFeed(client, id, handlers) {
  let held = true;
  let disposed = false;
  /** @type {(() => void)[]} */
  let waiting = [];

  /**
   * @template {SessionEvent} K
   * @param {K} name
   * @param {ClientEvents[K]} e
   */
  function handle(name, e) {
    const sid = 'session' in e ? e.session?.id : e.sid;
    if (sid === id) handlers[name](e);
  }
  /**
   * @template {SessionEvent} K
   * @param {K} name
   */
  const listen = (name) =>
    client.on(name, (e) => {
      if (disposed) return;
      if (held) waiting.push(() => handle(name, e));
      else handle(name, e);
    });
  const offs = EVENTS.map((name) => listen(name));

  return {
    /** Drops what waited: it belongs to the history being replaced. */
    hold() {
      held = true;
      waiting = [];
    },
    release() {
      held = false;
      const replay = waiting;
      waiting = [];
      for (const run of replay) run();
    },
    dispose() {
      disposed = true;
      for (const off of offs) off();
    },
  };
}
