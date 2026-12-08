// Which tabs each session has (desktop views and headless pages) and which one Claude's tools act on.
import type { App } from '../../core/app.ts';
import type { PWContext, PWPage } from './connections.ts';
import type { Dialogs } from './dialogs.ts';

export interface Tab {
  id: string;
  page: PWPage;
  desktop: boolean;
}
export interface Sess {
  tabs: Map<string, Tab>;
  active: string | null;
  seq: number;
}

export interface BrowserTabs {
  /** The session's tabs; undefined when it has none. */
  get(sid: string): Sess | undefined;
  hasDesktop(sid: string): boolean;
  /** Removes a tab from the books (the page itself is left to its owner). */
  drop(sid: string, id: string): void;
  /** Drops every desktop tab, or every headless one: their browser is gone. */
  dropAll(desktop: boolean): void;
  /** The tab Claude is working in: the active one; a headless tab is only made when the session has none. */
  current(sid: string): Promise<Tab>;
  newHeadless(sid: string): Promise<Tab>;
  /** Makes `id` the tab the tools act on; false when the session has no such tab. */
  activate(sid: string, id: string): boolean;
  /** A desktop view was bound to the session: it becomes a tab and takes over from any headless ones. */
  bindDesktop(sid: string, id: string, page: PWPage): Promise<void>;
  /** Forgets the session's desktop tabs (all, or the one named). */
  unbindDesktop(sid: string, id?: string): void;
  /** Asks the desktop app for a new view and waits until it is bound. */
  requestDesktopTab(sid: string): Promise<Tab>;
  /** The web app inside the ezAI desktop app says hello when a session page opens. */
  desktopHello(): void;
  /** Closes the session's headless pages and forgets all its tabs. */
  close(sid: string): Promise<void>;
}

export function createTabs(app: App, headless: () => Promise<PWContext>, dialogs: Pick<Dialogs, 'watch'>): BrowserTabs {
  const sess = new Map<string, Sess>();
  let lastDesktopHello = 0;
  const waiting = new Map<string, () => void>(); // `${sid}:${tabId}` -> resolves when the desktop app bound a tab Claude asked for
  const creating = new Map<string, Promise<Tab>>();
  /** Sessions closed while their first tab was being made: that tab is not kept. */
  const closes = new Set<string>();
  const startPages = new WeakMap<PWContext, Set<PWPage>>();
  /** Pages that were ever a session's tab: none is handed to another session. */
  const claimed = new WeakSet<PWPage>();

  const sessOf = (sid: string): Sess => {
    let x = sess.get(sid);
    if (!x) {
      x = { tabs: new Map(), active: null, seq: 0 };
      sess.set(sid, x);
    }
    return x;
  };
  const drop = (sid: string, id: string) => {
    const x = sess.get(sid);
    if (!x) return;
    x.tabs.delete(id);
    if (x.active === id) x.active = [...x.tabs.keys()].pop() ?? null;
    if (!x.tabs.size) sess.delete(sid);
  };
  const add = (sid: string, tab: Tab, activate: boolean) => {
    const x = sessOf(sid);
    x.tabs.set(tab.id, tab);
    if (activate || !x.active) x.active = tab.id;
    dialogs.watch(sid, tab.page, tab.desktop);
    tab.page.on('close', () => {
      if (sess.get(sid)?.tabs.get(tab.id) === tab) drop(sid, tab.id);
    });
  };
  const eachTab = (fn: (sid: string, t: Tab) => void) => {
    for (const [sid, x] of [...sess]) for (const t of [...x.tabs.values()]) fn(sid, t);
  };

  async function newHeadless(sid: string): Promise<Tab> {
    const ctx = await headless();
    // only the blank page the browser starts with is reused: any later page is a window some page opened, which that page can still reach
    let first = startPages.get(ctx);
    if (!first) {
      first = new Set(ctx.pages());
      startPages.set(ctx, first);
    }
    const page = [...first].find((pg) => !claimed.has(pg) && !pg.isClosed() && pg.url() === 'about:blank') ?? (await ctx.newPage());
    claimed.add(page);
    const tab: Tab = { id: `h${++sessOf(sid).seq}`, page, desktop: false };
    add(sid, tab, true);
    return tab;
  }

  async function current(sid: string): Promise<Tab> {
    const x = sess.get(sid);
    const have = x?.active ? x.tabs.get(x.active) : undefined;
    if (have && !have.page.isClosed()) return have;
    const other = x ? [...x.tabs.values()].find((t) => !t.page.isClosed()) : undefined;
    if (x && other) {
      x.active = other.id;
      return other;
    }
    const pending = creating.get(sid);
    if (pending) return pending;
    const made = (async () => {
      // in the desktop app Claude works in the visible panel: ask the open session page to show it and give the app a moment to bind a view
      if (Date.now() - lastDesktopHello < 600_000) {
        app.emit('browser.wantPane', { sid }, 'sessions');
        for (let i = 0; i < 60; i++) {
          const t = [...(sess.get(sid)?.tabs.values() ?? [])].find((x) => x.desktop && !x.page.isClosed());
          if (t) return t;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      return newHeadless(sid);
    })();
    const p = made.then(async (tab) => {
      if (!closes.has(sid)) return tab;
      drop(sid, tab.id);
      if (!tab.desktop) await tab.page.close().catch(() => {});
      throw new Error('the session was closed');
    });
    creating.set(sid, p);
    try {
      return await p;
    } finally {
      creating.delete(sid);
      closes.delete(sid);
    }
  }

  return {
    get: (sid) => sess.get(sid),
    hasDesktop: (sid) => [...(sess.get(sid)?.tabs.values() ?? [])].some((t) => t.desktop),
    drop,
    dropAll(desktop) {
      eachTab((sid, t) => {
        if (t.desktop === desktop) drop(sid, t.id);
      });
    },
    current,
    newHeadless,
    activate(sid, id) {
      const x = sess.get(sid);
      if (!x?.tabs.has(id)) return false;
      x.active = id;
      return true;
    },

    async bindDesktop(sid, id, page) {
      const x = sessOf(sid);
      // the desktop view takes over from headless tabs; a tool call still running on one of them is retried on the new tab
      const headlessTabs = [...x.tabs.values()].filter((t) => !t.desktop);
      const hadDesktop = [...x.tabs.values()].some((t) => t.desktop);
      const active = x.tabs.get(x.active ?? '');
      const resume = !hadDesktop ? (active?.desktop === false ? active.page.url() : headlessTabs.at(-1)?.page.url()) : null;
      const key = `${sid}:${id}`;
      add(sid, { id, page, desktop: true }, !hadDesktop || waiting.has(key));
      waiting.get(key)?.();
      waiting.delete(key);
      if (resume && resume !== 'about:blank' && page.url() === 'about:blank')
        await page.goto(resume, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      for (const t of headlessTabs) {
        drop(sid, t.id);
        await t.page.close().catch(() => {});
      }
    },

    unbindDesktop(sid, id) {
      for (const t of [...(sess.get(sid)?.tabs.values() ?? [])]) if (t.desktop && (!id || t.id === id)) drop(sid, t.id);
    },

    async requestDesktopTab(sid) {
      // the app owns the views: ask it for one and wait until it is bound
      const id = `c${++sessOf(sid).seq}`;
      const key = `${sid}:${id}`;
      const bound = new Promise<void>((res, rej) => {
        const t = setTimeout(() => {
          waiting.delete(key);
          rej(new Error('The ezAI desktop app did not open a tab. Ask the user to open this session in the app.'));
        }, 10_000);
        waiting.set(key, () => {
          clearTimeout(t);
          res();
        });
      });
      app.emit('browser.wantTab', { sid, tabId: id }, 'sessions');
      await bound;
      const made = sess.get(sid)?.tabs.get(id);
      if (!made) throw new Error(`tab ${id} was closed before it could be used`);
      return made;
    },

    desktopHello() {
      lastDesktopHello = Date.now();
    },

    async close(sid) {
      if (creating.has(sid)) closes.add(sid);
      const x = sess.get(sid);
      if (!x) return;
      sess.delete(sid);
      for (const t of x.tabs.values()) if (!t.desktop) await t.page.close().catch(() => {}); // desktop views belong to the app
    },
  };
}
