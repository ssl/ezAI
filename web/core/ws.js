// WebSocket client for the ezAI protocol (protocol/index.ts).

/**
 * A reply to a request, or an event that carries its own name.
 * @typedef {{ id: number, ok: boolean, result?: unknown, error?: ProtoError }} ReplyFrame
 * @typedef {{ [K in keyof EventPayloads]: { ev: K } & EventPayloads[K] }[keyof EventPayloads]} EventFrame
 */
/** @typedef {{ [K in keyof ClientEvents]?: Set<(e: ClientEvents[K]) => void> }} Handlers */

/**
 * A reply has a numeric id; an event may carry an id too, but that one is a string.
 * @param {ReplyFrame | EventFrame} f
 * @returns {f is ReplyFrame}
 */
const isReply = (f) => 'id' in f && typeof f.id === 'number';

/**
 * Past this a request counts as lost, so the waiting view can say so.
 */
export const REQUEST_TIMEOUT_MS = 120_000;
/** A phone that changes networks can leave a socket opening for minutes without a word. */
export const CONNECT_TIMEOUT_MS = 8_000;
/** How long a connection gets to show it is still there, after the page was away. */
const ALIVE_MS = 5_000;

/**
 * null for text that is not a JSON object: one bad frame must not stop the rest.
 * @param {unknown} data
 * @returns {ReplyFrame | EventFrame | null}
 */
function parseFrame(data) {
  try {
    /** @type {ReplyFrame | EventFrame | null} */
    const f = JSON.parse(String(data));
    return typeof f === 'object' && f !== null ? f : null;
  } catch {
    return null;
  }
}

/** @implements {Client} */
export class EzClient extends EventTarget {
  /**
   * @param {string} url
   * @param {string} token
   * @param {string} [pair] a one-time pairing code, signed in with instead of the token; the daemon answers with a device token, kept for reconnects
   */
  constructor(url, token, pair) {
    super();
    this.url = url;
    this.token = token;
    this.pair = pair;
    /** @type {WebSocket | null} */
    this.ws = null;
    this.nextId = 1;
    /** @type {Map<number, { resolve: (result: unknown) => void, reject: (error: Error) => void, timer: ReturnType<typeof setTimeout> | undefined }>} */
    this.pending = new Map();
    /** @type {Handlers} no prototype, since event names come straight off the wire */
    this.handlers = Object.create(null);
    /** @type {Set<(e: AnyClientEvent) => void>} the '*' subscribers */
    this.all = new Set();
    /** @type {ClientStatus} */
    this.status = 'idle';
    /** @type {Scope[]} */
    this.scopes = [];
    /** @type {string | undefined} */
    this.clientId = undefined;
    this.retry = 0;
    this.closedByUser = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.reconnectTimer = undefined;
  }

  /** Resolves after auth.ok; rejects with code 4001 on a bad token. Reconnects by itself afterwards. */
  connect() {
    return /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        this.setStatus('connecting');
        const ws = new WebSocket(this.url);
        this.ws = ws;
        let authed = false;
        let over = false;
        const timer = setTimeout(() => this.drop(), CONNECT_TIMEOUT_MS);
        ws.onopen = () => ws.send(JSON.stringify(this.pair ? { op: 'auth', pair: this.pair } : { op: 'auth', token: this.token }));
        ws.onmessage = (m) => {
          const f = parseFrame(m.data);
          if (!f) return;
          if ('ev' in f && f.ev === 'auth.ok') {
            authed = true;
            clearTimeout(timer);
            this.retry = 0;
            if (this.pair && f.token) this.token = f.token;
            this.pair = undefined;
            this.scopes = f.scopes;
            this.clientId = f.clientId;
            this.setStatus('open');
            resolve();
            return;
          }
          if (isReply(f)) {
            const p = this.pending.get(f.id);
            if (p) {
              this.pending.delete(f.id);
              clearTimeout(p.timer);
              if (f.ok) p.resolve(f.result);
              else p.reject(Object.assign(new Error(f.error?.message), { code: f.error?.code, details: f.error?.details }));
            }
            return;
          }
          if ('ev' in f && f.ev) this.fire(f.ev, f);
        };
        ws.onclose = (e) => {
          if (over) return;
          over = true;
          clearTimeout(timer);
          for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            p.reject(Object.assign(new Error('connection closed'), { code: 'unavailable' }));
          }
          this.pending.clear();
          if (e.code === 4001) {
            this.setStatus('unauthorized');
            if (!authed) reject(Object.assign(new Error('unauthorized'), { code: 4001 }));
            return;
          }
          this.setStatus('closed');
          if (!authed) {
            reject(Object.assign(new Error('connection failed'), { code: 'unavailable' }));
          }
          if (!this.closedByUser && authed) this.scheduleReconnect();
        };
      })
    );
  }

  /** Ends a connection that no longer answers: closing such a socket may not tell anybody. */
  drop() {
    const ws = this.ws;
    ws?.close();
    ws?.onclose?.(/** @type {CloseEvent} */ ({ code: 1006 }));
  }

  /** The page is back in front, or the network is: what died meanwhile is replaced now instead of at the next try. */
  wake() {
    if (this.closedByUser) return;
    if (this.status === 'closed') {
      clearTimeout(this.reconnectTimer);
      this.retry = 0;
      this.scheduleReconnect(0);
    } else if (this.status === 'open') {
      const { ws } = this;
      this.request('hello', {}, { timeoutMs: ALIVE_MS }).catch(() => {
        if (this.ws === ws && this.status === 'open') this.drop();
      });
    }
  }

  /** @param {number} [delay] */
  scheduleReconnect(delay = Math.min(15000, 500 * 2 ** this.retry++)) {
    this.reconnectTimer = setTimeout(
      () =>
        this.connect()
          .then(() => this.fire('reconnected', {}))
          .catch(() => this.status !== 'unauthorized' && !this.closedByUser && this.scheduleReconnect()),
      delay,
    );
  }

  close() {
    this.closedByUser = true;
    // a pending reconnect would reopen the connection after the user closed it
    clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }

  /**
   * Rejects with a RequestError, also when no reply came within `timeoutMs` (0 waits without limit).
   * @template {keyof OpResults} K
   * @param {K} op
   * @param {object} [params]
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<OpResults[K]>}
   */
  request(op, params = {}, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(Object.assign(new Error('not connected'), { code: 'unavailable' }));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            // a reply that still arrives finds no one waiting and is dropped
            this.pending.delete(id);
            reject(Object.assign(new Error(`no answer to ${op}`), { code: 'unavailable' }));
          }, timeoutMs)
        : undefined;
      this.pending.set(id, { resolve: (result) => resolve(/** @type {OpResults[K]} */ (result)), reject, timer });
      ws.send(JSON.stringify({ id, op, params }));
    });
  }

  /**
   * Returns an unsubscribe function. '*' receives every event.
   * @template {keyof ClientEvents} K
   * @overload
   * @param {K} ev
   * @param {(e: ClientEvents[K]) => void} fn
   * @returns {() => void}
   */
  /**
   * @overload
   * @param {'*'} ev
   * @param {(e: AnyClientEvent) => void} fn
   * @returns {() => void}
   */
  /**
   * @param {keyof ClientEvents | '*'} ev
   * @param {(e: AnyClientEvent) => void} fn
   */
  on(ev, fn) {
    if (ev === '*') {
      this.all.add(fn);
      return () => this.all.delete(fn);
    }
    return this.subscribe(ev, fn);
  }

  /**
   * @template {keyof ClientEvents} K
   * @param {K} ev
   * @param {(e: ClientEvents[K]) => void} fn
   * @returns {() => void}
   */
  subscribe(ev, fn) {
    /** @type {Set<(e: ClientEvents[K]) => void>} */
    const set = this.handlers[ev] ?? new Set();
    // TypeScript reads `handlers[ev]` per event but writes it as all events at once
    this.handlers[ev] = /** @type {Handlers[K]} */ (set);
    set.add(fn);
    return () => this.handlers[ev]?.delete(fn);
  }

  /**
   * @template {keyof ClientEvents} K
   * @param {K} ev
   * @param {ClientEvents[K]} data
   */
  fire(ev, data) {
    for (const fn of this.handlers[ev] ?? []) {
      try {
        fn(data);
      } catch (e) {
        console.error(e);
      }
    }
    for (const fn of this.all) {
      try {
        fn(data);
      } catch (e) {
        console.error(e);
      }
    }
  }

  /** @param {ClientStatus} s */
  setStatus(s) {
    this.status = s;
    this.fire('status', { status: s });
  }
}
