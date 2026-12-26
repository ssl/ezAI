// The newest page of the sessions seen lately, kept up to date from the events that come in anyway, so opening one shows
// its text at once instead of asking the daemon first. The view still asks, and corrects what this copy missed.

import { PAGE, windowParams } from '../components/session/older-pages.js';

const MAX_SESSIONS = 40;
/** Messages a copy may grow to before the oldest go. */
const MAX_MESSAGES = PAGE + 30;
/** How many of the newest sessions are fetched ahead once the app is up. */
const AHEAD = 8;

/**
 * @typedef {object} SessionCache
 * @property {(id: string) => SessionDetail | null} get
 * @property {(id: string, detail: SessionDetail) => void} put
 * @property {(id: string) => void} drop
 * @property {(id: string) => void} prefetch fetches a session that is not here yet
 * @property {(sessions: Session[]) => void} warm fetches the newest of them, one by one
 */

/** @type {WeakMap<Client, SessionCache>} */
const caches = new WeakMap();

/** @param {Client} client */
export function sessionCache(client) {
  let c = caches.get(client);
  if (!c) {
    c = create(client);
    caches.set(client, c);
  }
  return c;
}

/**
 * Whether two copies of a history would look the same: a message never changes, it only gets parts added.
 * @param {SessionDetail} a
 * @param {SessionDetail} b
 */
export function sameHistory(a, b) {
  const calls = (/** @type {SessionDetail} */ d) => (d.pendingApprovals ?? []).map((p) => p.aid).join();
  return (
    a.messages.length === b.messages.length &&
    a.hasMore === b.hasMore &&
    calls(a) === calls(b) &&
    a.messages.every((m, i) => m.id === b.messages[i]?.id && m.parts.length === b.messages[i]?.parts.length)
  );
}

/**
 * @param {Client} client
 * @returns {SessionCache}
 */
function create(client) {
  /** Least recently used first. @type {Map<string, SessionDetail>} */
  const kept = new Map();
  /** @type {Set<string>} */
  const asked = new Set();
  let live = 0;

  /** @param {string} id @param {SessionDetail} detail */
  const put = (id, detail) => {
    kept.delete(id);
    const cut = detail.messages.length > PAGE;
    kept.set(id, {
      ...detail,
      messages: detail.messages.slice(-PAGE),
      hasMore: detail.hasMore || cut,
      pendingApprovals: [...(detail.pendingApprovals ?? [])],
      tasks: [...(detail.tasks ?? [])],
    });
    const oldest = kept.size > MAX_SESSIONS ? kept.keys().next() : null;
    if (oldest && !oldest.done) kept.delete(oldest.value);
  };
  /** @param {string} id */
  const prefetch = (id) => {
    if (kept.has(id) || asked.has(id) || client.status !== 'open') return Promise.resolve();
    asked.add(id);
    return client
      .request('sessions.get', windowParams(id, null))
      .then((d) => {
        // events that came while it was on its way may be missing: the view asks again when it opens
        if (!kept.has(id)) put(id, d);
      })
      .catch(() => {})
      .finally(() => asked.delete(id));
  };

  client.on('session.updated', (e) => {
    const d = kept.get(e.session.id);
    if (!d) return;
    d.session = e.session;
    if (e.session.status !== 'waiting_approval') d.pendingApprovals = [];
  });
  client.on('session.message', (e) => {
    const d = kept.get(e.sid);
    if (!d || d.messages.some((m) => m.id === e.message.id)) return;
    d.messages.push(e.message);
    if (d.messages.length > MAX_MESSAGES) {
      d.messages = d.messages.slice(-PAGE);
      d.hasMore = true;
    }
  });
  client.on('session.tool', (e) => {
    const d = kept.get(e.sid);
    if (!d) return;
    const parent = e.part.parentToolUseId;
    const at = parent
      ? d.messages.findLastIndex((m) => m.parts.some((p) => p.type === 'tool_use' && p.toolUseId === parent))
      : d.messages.findLastIndex((m) => m.role !== 'system');
    const m = d.messages[at];
    // a copy, since the view may be drawing the message it was given
    if (m?.role === 'assistant') d.messages[at] = { ...m, parts: [...m.parts, e.part] };
    else if (!parent) {
      live += 1;
      d.messages.push({ id: `live-${live}`, role: 'assistant', parts: [e.part], createdAt: new Date().toISOString() });
    }
  });
  client.on('session.approval', (e) => {
    const { sid, ...approval } = e;
    kept.get(sid)?.pendingApprovals.push(approval);
  });
  client.on('session.task', (e) => {
    const d = kept.get(e.sid);
    if (!d) return;
    const i = d.tasks.findIndex((x) => x.id === e.task.id);
    if (i >= 0) d.tasks[i] = e.task;
    else d.tasks.push(e.task);
  });
  client.on('session.process', (e) => {
    const d = kept.get(e.sid);
    if (d) d.process = e.alive;
  });
  client.on('session.goal', (e) => {
    const d = kept.get(e.sid);
    if (d) d.goal = e.goal;
  });
  client.on('session.history', (e) => kept.delete(e.sid));
  client.on('session.deleted', (e) => kept.delete(e.id));

  return {
    get(id) {
      const d = kept.get(id);
      if (!d) return null;
      kept.delete(id);
      kept.set(id, d);
      return { ...d, messages: [...d.messages], pendingApprovals: [...d.pendingApprovals], tasks: [...d.tasks] };
    },
    put,
    drop: (id) => kept.delete(id),
    prefetch,
    warm(sessions) {
      const next = sessions
        .filter((s) => !s.archived && !s.hidden)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, AHEAD)
        .map((s) => s.id);
      const step = () => {
        const id = next.shift();
        if (id) prefetch(id).then(() => setTimeout(step, 50));
      };
      setTimeout(step, 500);
    },
  };
}
