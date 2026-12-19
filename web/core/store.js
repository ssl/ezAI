// Store adapters with one interface, chosen by "store" in web/config.json: "daemon", "browser" or { "url": "..." }.

/**
 * @param {StoreKind} kind
 * @param {Client} client
 * @returns {Store}
 */
export function createStore(kind, client) {
  if (kind === 'daemon') return daemonStore(client);
  if (kind === 'browser') return browserStore();
  if (kind && typeof kind === 'object' && kind.url) return remoteStore(kind.url);
  throw new Error(`unknown store: ${JSON.stringify(kind)}`);
}

/**
 * @param {Client} client
 * @returns {Store}
 */
function daemonStore(client) {
  return {
    async get(key) {
      return (await client.request('store.get', { key })).value;
    },
    async set(key, value) {
      await client.request('store.set', { key, value });
    },
    async delete(key) {
      await client.request('store.delete', { key });
    },
    async list(prefix = '') {
      return client.request('store.list', { prefix });
    },
  };
}

/** @returns {Store} */
function browserStore(ns = 'ezai:') {
  const ls = (() => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  })();
  /** @type {Map<string, string>} */
  const mem = new Map();
  return {
    async get(key) {
      try {
        const v = ls ? ls.getItem(ns + key) : mem.get(key);
        return v == null ? null : JSON.parse(v);
      } catch {
        return null;
      }
    },
    async set(key, value) {
      const s = JSON.stringify(value);
      try {
        ls ? ls.setItem(ns + key, s) : mem.set(key, s);
      } catch {}
    },
    async delete(key) {
      try {
        ls ? ls.removeItem(ns + key) : mem.delete(key);
      } catch {}
    },
    async list(prefix = '') {
      const keys = ls
        ? Object.keys(ls)
            .filter((k) => k.startsWith(ns))
            .map((k) => k.slice(ns.length))
        : [...mem.keys()];
      return keys.filter((k) => k.startsWith(prefix)).sort();
    },
  };
}

// Remote store contract: GET/PUT/DELETE {url}/{key}, GET {url}?prefix= returns string[]. The host handles auth with cookies.
/**
 * @param {string} base
 * @returns {Store}
 */
function remoteStore(base) {
  /** @param {string} k */
  const u = (k) => `${base.replace(/\/$/, '')}/${encodeURIComponent(k)}`;
  /** @param {Response} r */
  const ok = async (r) => {
    if (!r.ok && r.status !== 404) throw new Error(`store ${r.status}`);
    return r;
  };
  return {
    async get(key) {
      const r = await ok(await fetch(u(key), { credentials: 'include' }));
      return r.status === 404 ? null : (await r.json()).value;
    },
    async set(key, value) {
      await ok(
        await fetch(u(key), {
          method: 'PUT',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ value }),
        }),
      );
    },
    async delete(key) {
      await ok(await fetch(u(key), { method: 'DELETE', credentials: 'include' }));
    },
    async list(prefix = '') {
      return (await ok(await fetch(`${base}?prefix=${encodeURIComponent(prefix)}`, { credentials: 'include' }))).json();
    },
  };
}

/**
 * Takes the token, or the one-time pairing code of a sign-in code, out of a hash such as "#token=…", "#pair=…" or "#/s/1?token=…".
 * @param {string} hash
 * @returns {{ token: string | null, pair: string | null, hash: string }} the hash that is left still names the same page
 */
export function splitToken(hash) {
  const [path = '', query] = hash.replace(/^#/, '').split('?');
  // a hash without a path is a query of its own
  const bare = query === undefined && !path.startsWith('/');
  const params = new URLSearchParams(bare ? path : (query ?? ''));
  const token = params.get('token');
  const pair = params.get('pair');
  params.delete('token');
  params.delete('pair');
  const rest = params.toString();
  return { token, pair, hash: `#${bare ? '/' : path}${rest ? `?${rest}` : ''}` };
}

/** The token stays in the browser, never in a remote store. */
export const tokenStore = {
  get() {
    try {
      return localStorage.getItem('ezai:token');
    } catch {
      return null;
    }
  },
  /** @param {string} t */
  set(t) {
    try {
      localStorage.setItem('ezai:token', t);
    } catch {}
  },
  clear() {
    try {
      localStorage.removeItem('ezai:token');
    } catch {}
  },
};
