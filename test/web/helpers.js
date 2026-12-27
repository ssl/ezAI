// Browser stand-ins: the web app has no build step, so its modules load in Node as they are.
import { readFile } from 'node:fs/promises';

const I18N = new URL('../../web/i18n/', import.meta.url);

/** Loads the real translations through loadI18n, with fetch reading web/i18n from disk. */
export async function loadTranslations(lang = 'nl') {
  // loadI18n only sets attributes on the root element
  if (!globalThis.document)
    Object.defineProperty(globalThis, 'document', { value: { documentElement: {} }, writable: true, configurable: true });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (path) => {
    try {
      return new Response(await readFile(new URL(String(path).replace(/^i18n\//, ''), I18N), 'utf8'));
    } catch {
      return new Response('{}', { status: 404 });
    }
  };
  try {
    const { loadI18n } = await import('../../web/core/ui.js');
    await loadI18n(lang);
  } finally {
    globalThis.fetch = realFetch;
  }
}

/**
 * An in-memory store; `writes` counts the writes.
 * @param {Record<string, unknown>} initial
 */
export function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  const store = {
    writes: 0,
    /** @param {string} key */
    async get(key) {
      return data.has(key) ? structuredClone(data.get(key)) : null;
    },
    /**
     * @param {string} key
     * @param {unknown} value
     */
    async set(key, value) {
      store.writes++;
      data.set(key, structuredClone(value));
    },
    /** @param {string} key */
    async delete(key) {
      data.delete(key);
    },
    async list(prefix = '') {
      return [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
  };
  return store;
}

let copy = 0;
/**
 * A fresh copy of a module that keeps state at module level.
 * @param {string} path relative to this file
 */
export const fresh = (path) => import(`${new URL(path, import.meta.url).href}?copy=${++copy}`);

/** The little of a DOM node that h() and the components under test touch: attributes, children, listeners. */
class FakeNode {
  /** @type {FakeNode[]} */
  childNodes = [];
  /** @type {FakeNode | null} */
  parentNode = null;
  /** @param {...(FakeNode | string)} nodes */
  append(...nodes) {
    for (const node of nodes) {
      const child = node instanceof FakeNode ? node : new FakeText(String(node));
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }
  /** @param {...FakeNode} nodes */
  prepend(...nodes) {
    for (const node of nodes.reverse()) this.insertBefore(node, this.childNodes[0] ?? null);
  }
  /** @param {...FakeNode} nodes */
  after(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    const next = parent.childNodes[parent.childNodes.indexOf(this) + 1] ?? null;
    for (const node of nodes) parent.insertBefore(node, next);
  }
  /** @param {...(FakeNode | string)} nodes */
  replaceChildren(...nodes) {
    this.childNodes = [];
    this.append(...nodes);
  }
  /**
   * @param {FakeNode} node
   * @param {FakeNode | null} ref
   */
  insertBefore(node, ref) {
    node.remove();
    node.parentNode = this;
    const at = ref ? this.childNodes.indexOf(ref) : -1;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, node);
    return node;
  }
  remove() {
    const parent = this.parentNode;
    if (parent) parent.childNodes = parent.childNodes.filter((n) => n !== this);
    this.parentNode = null;
  }
  /** @returns {string} */
  get textContent() {
    return this.childNodes.map((n) => n.textContent).join('');
  }
  set textContent(text) {
    this.replaceChildren(...(text ? [text] : []));
  }
}
class FakeText extends FakeNode {
  /** @param {string} text */
  constructor(text) {
    super();
    this.text = text;
  }
  get textContent() {
    return this.text;
  }
  set textContent(text) {
    this.text = text;
  }
}
class FakeElement extends FakeNode {
  /** @type {Record<string, string>} */
  attributes = {};
  /** @type {Record<string, string>} */
  dataset = {};
  style = { setProperty() {}, removeProperty() {} };
  classList = { add() {} };
  /** @type {Record<string, Array<(event: unknown) => void>>} */
  listeners = {};
  hidden = false;
  /** @param {string} tag */
  constructor(tag) {
    super();
    this.tagName = tag;
  }
  /**
   * @param {string} name
   * @param {string} value
   */
  setAttribute(name, value) {
    this.attributes[name] = value;
    if (name === 'hidden') this.hidden = true;
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => String(c).toUpperCase())] = value;
  }
  /** @param {string} name */
  removeAttribute(name) {
    delete this.attributes[name];
  }
  /**
   * @param {string} type
   * @param {(event: unknown) => void} fn
   */
  addEventListener(type, fn) {
    const list = this.listeners[type] ?? [];
    list.push(fn);
    this.listeners[type] = list;
  }
  /**
   * Every element below this one, itself included, in document order.
   * @returns {FakeElement[]}
   */
  all() {
    return [this, ...this.childNodes.flatMap((n) => (n instanceof FakeElement ? n.all() : []))];
  }
  /**
   * Only a list of tag names, such as `button, input`.
   * @param {string} selector
   */
  querySelectorAll(selector) {
    const tags = selector.split(',').map((s) => s.trim());
    if (tags.some((tag) => !/^[a-z]+$/.test(tag))) throw new Error(`the fake DOM only selects by tag name: ${selector}`);
    return this.all()
      .slice(1)
      .filter((el) => tags.includes(el.tagName));
  }
  /** @param {string} selector */
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  /**
   * The elements below this one with that data-part.
   * @param {string} name
   */
  parts(name) {
    return this.all().filter((el) => el.dataset.part === name);
  }
}

/**
 * defineProperty because the stand-ins are deliberately less than the browser types.
 * @param {string} name
 * @param {unknown} value
 */
export function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

/**
 * Stands in for `document`, `window`, `location` and `Node` where a component only builds elements.
 * No layout and no selectors: what needs those is tested in e2e/.
 */
export function fakeDom() {
  /** @param {string} tag */
  const create = (tag) => new FakeElement(tag);
  setGlobal('Node', FakeNode);
  setGlobal('document', {
    documentElement: create('html'),
    body: create('body'),
    createElement: create,
    /**
     * @param {string} _ns
     * @param {string} tag
     */
    createElementNS: (_ns, tag) => create(tag),
    /** @param {string} text */
    createTextNode: (text) => new FakeText(text),
  });
  setGlobal('window', new EventTarget());
  setGlobal('location', { hash: '' });
  /** @type {{ state: unknown, replaceState(state: unknown): void, go(steps: number): void }} */
  const history = {
    state: null,
    replaceState(state) {
      history.state = state;
    },
    go() {},
  };
  setGlobal('history', history);
  /** @param {string} tag */
  const el = (tag) => document.createElement(tag);
  return { el };
}

/**
 * The FakeElement behind what a component built under fakeDom().
 * @param {unknown} node
 * @returns {FakeElement}
 */
export function fake(node) {
  if (!(node instanceof FakeElement)) throw new TypeError('not an element made under fakeDom()');
  return node;
}

// fixtures: complete wire objects, so a test only spells out what it is about
const CREATED = '2026-01-01T00:00:00.000Z';

/**
 * Availability of both kinds, for `profile({ kinds })` and model options.
 * @returns {Record<SessionKind, KindAvailability>}
 */
export const bothKinds = (images = true) => ({ chat: { ok: true, images }, code: { ok: true, images } });

/**
 * @param {Partial<Profile>} [overrides]
 * @returns {Profile}
 */
export const profile = (overrides = {}) => ({
  id: 'p1',
  label: 'Account',
  type: 'claude',
  color: 1,
  hasSecret: true,
  images: true,
  kinds: { chat: { ok: true, images: true }, code: { ok: true, images: true } },
  ...overrides,
});

/**
 * @param {Partial<LimitWindow>} [overrides]
 * @returns {LimitWindow}
 */
export const limitWindow = (overrides = {}) => ({
  key: 'five_hour',
  utilization: 0,
  resetsAt: null,
  status: 'allowed',
  updatedAt: CREATED,
  ...overrides,
});

/**
 * @param {Partial<Session>} [overrides]
 * @returns {Session}
 */
export const session = (overrides = {}) => ({
  id: 's1',
  kind: 'code',
  profileId: 'p1',
  model: '',
  cwd: null,
  title: 'Session',
  status: 'idle',
  permissionMode: 'ask',
  createdAt: CREATED,
  updatedAt: CREATED,
  effort: 'default',
  browser: true,
  ...overrides,
});

/**
 * @param {Partial<SessionMessage>} [overrides]
 * @returns {SessionMessage}
 */
export const message = (overrides = {}) => ({ id: 'm1', role: 'user', parts: [], createdAt: CREATED, ...overrides });

/**
 * @param {string} text
 * @returns {MessagePartOf<'text'>}
 */
export const textPart = (text) => ({ type: 'text', text });

/**
 * @param {Partial<CommandInfo>} [overrides]
 * @returns {CommandInfo}
 */
export const command = (overrides = {}) => ({ name: 'deploy', description: '', kind: 'command', ...overrides });

/**
 * A connected client without a daemon: `reply(op, params)` gives the result of every request.
 * @param {Partial<Omit<Client, 'request'>> & { reply?: (op: keyof OpResults, params: object) => unknown }} [overrides]
 * @returns {Client}
 */
export function fakeClient({ reply = () => ({}), ...overrides } = {}) {
  /**
   * @template {keyof OpResults} K
   * @param {K} op
   * @param {object} [params]
   * @returns {Promise<OpResults[K]>}
   */
  const request = async (op, params = {}) => /** @type {OpResults[K]} */ (reply(op, params));
  return { status: 'open', scopes: ['admin'], connect: async () => {}, close() {}, wake() {}, on: () => () => {}, request, ...overrides };
}

/**
 * `window.ezaiDesktop` with a browser that has no tabs.
 * @returns {EzaiDesktop}
 */
export function fakeDesktop() {
  const none = { active: null, tabs: [] };
  return {
    version: 1,
    window: null,
    browser: {
      attach: async (_sid, tabId = 't1') => ({ ...none, tabId, targetId: 'target', cdpPort: 0 }),
      bounds() {},
      nav: async () => {},
      tabs: async () => none,
      newTab: async (_sid, _url, tabId = 't1') => tabId,
      activate: async () => {},
      closeTab: async () => {},
      close: async () => {},
      onTabs: () => () => {},
      onState: () => () => {},
    },
  };
}
