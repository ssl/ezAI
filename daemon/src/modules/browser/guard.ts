// Stops a tab from loading a page of an origin its session has not allowed, before the request for it is sent.
import type { App } from '../../core/app.ts';
import { errText } from '../../lib/errors.ts';
import { httpOrigin } from '../../sessions/browser-tools.ts';
import type { PWContext, PWPage } from './connections.ts';
import type { Tab } from './tabs.ts';

type CDPSession = import('playwright-core').CDPSession;
type Paused = { requestId: string; frameId: string; request: { url: string } };
type TargetLite = { type: string; openerId?: string; url: string };

/** How long the guard waits for the browser to answer; a call that takes longer fails, and a paused request it was for is cancelled. */
export const CDP_TIMEOUT_MS = 5_000;

interface PageGuard {
  sid: string;
  /** A desktop view is the user's own browser as well, so its guard holds only while a tool runs on it. */
  desktop: boolean;
  busy: number;
  /** Origins the session's tools were approved to load in this tab; a popup shares the set of the tab that opened it. */
  granted: Set<string>;
  /** The URL of the page the tab shows. */
  shown(): string;
  /** The page of a tab; a window some page opened has none. */
  page?: PWPage;
  /** For a window some page opened: the target id of the tab it descends from. */
  tab?: string;
  /** For a window some page opened: the origin of the page that opened it, which the window may load while it shows no page. */
  openerOrigin?: string | null;
  /** The origin of the last page load the guard let this page send. */
  passed?: string;
}

interface DesktopGuard extends PageGuard {
  page: PWPage;
  fetch?: Promise<CDPSession>;
  /** The URL the view showed when the guard last looked. */
  url: string;
}

/** What the guard knows of one headless browser: its page targets and the guard of each, by target id (which is also the id of the page's main frame). */
interface Watch {
  targets: Map<string, TargetLite>;
  guards: Map<string, PageGuard>;
}

export interface NavigationGuard {
  /** Runs `fn` while the guard of `tab` holds. */
  hold<T>(sid: string, tab: Tab, fn: () => Promise<T>): Promise<T>;
  /** The tool call that loads `origin` in `page` was approved. */
  grant(page: PWPage, origin: string): void;
  /** Whether a page of the session was stopped since the last `takeStopped`. */
  stopped(sid: string): boolean;
  /** Resolves `p`, or false as soon as a page load of the session is stopped: the page that was loading then never finishes. */
  orStopped<T>(sid: string, p: Promise<T>): Promise<T | false>;
  /** The origins stopped for the session since the last call. */
  takeStopped(sid: string): Stops;
}

/** `held`: page loads cancelled before their request went out; `left`: pages that showed an origin without a load the guard could check, which were taken off it. */
export interface Stops {
  held: string[];
  left: string[];
}

function withinMs<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The browser did not answer (${what}) in time, so the page load was not allowed.`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Opens a CDP session with a time limit; one that opens after the limit is closed again. */
async function openSessionMs(ms: number, open: Promise<CDPSession>, what: string): Promise<CDPSession> {
  try {
    return await withinMs(ms, open, what);
  } catch (e) {
    open.then((s) => s.detach()).catch(() => {});
    throw e;
  }
}

const docPatterns = { patterns: [{ urlPattern: '*', resourceType: 'Document' as const, requestStage: 'Request' as const }] };

/** `cdpTimeoutMs`: see CDP_TIMEOUT_MS; tests shorten it. */
export function createNavigationGuard(app: App, { cdpTimeoutMs = CDP_TIMEOUT_MS } = {}): NavigationGuard {
  const within = <T>(p: Promise<T>, what: string) => withinMs(cdpTimeoutMs, p, what);
  const openSession = (open: Promise<CDPSession>, what: string) => openSessionMs(cdpTimeoutMs, open, what);
  const pageGuards = new WeakMap<PWPage, PageGuard>();
  const desktopGuards = new WeakMap<PWPage, DesktopGuard>();
  const watches = new WeakMap<PWContext, Promise<Watch>>();
  const targetIds = new WeakMap<PWPage, Promise<string>>();
  const stops = new Map<string, { held: Set<string>; left: Set<string> }>();
  const stopSignals = new Map<string, AbortController>();

  /** Whether `g` may go from the page at `from` to a page of `origin`. */
  function mayGo(g: PageGuard, origin: string, from = g.shown()): boolean {
    if (g.desktop && g.busy === 0) return true;
    const shown = httpOrigin(from);
    if (origin === shown || g.granted.has(origin)) return true;
    if (!shown && origin === g.openerOrigin) return true;
    return app.services.sessions?.pageAllowed(g.sid, origin) ?? false;
  }

  function stop(sid: string, origin: string, kind: keyof Stops = 'held'): void {
    let s = stops.get(sid);
    if (!s) {
      s = { held: new Set(), left: new Set() };
      stops.set(sid, s);
    }
    s[kind].add(origin);
    stopSignals.get(sid)?.abort();
  }

  /** Checks a page that now shows `url`: one that got there without a page load the guard let through, as a preloaded or cached page does, is taken off it. */
  function committed(g: PageGuard, from: string, url: string, takeOff: () => void): void {
    const origin = httpOrigin(url);
    if (!origin || origin === g.passed || mayGo(g, origin, from)) return;
    stop(g.sid, origin, 'left');
    takeOff();
  }

  function decided(g: PageGuard, origin: string): boolean {
    const go = mayGo(g, origin);
    if (go) g.passed = origin;
    else stop(g.sid, origin);
    return go;
  }

  /** Answers a paused request; the decision is made before anything is awaited, so no request stays paused on the guard. */
  function answer(s: CDPSession, e: Paused, go: boolean): void {
    const sent = go
      ? s.send('Fetch.continueRequest', { requestId: e.requestId })
      : // Aborted cancels the navigation and leaves the page that was there
        s.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'Aborted' });
    within(sent, 'answer a page load').catch(() => {});
  }

  /** The guard of a headless page target; a new window gets one bound to the session of the page that opened it. */
  function guardOf(w: Watch, id: string): PageGuard | undefined {
    const own = w.guards.get(id);
    if (own) return own;
    const t = w.targets.get(id);
    if (t?.type !== 'page' || !t.openerId || t.openerId === id) return undefined;
    const parent = guardOf(w, t.openerId);
    if (!parent) return undefined;
    const g: PageGuard = {
      sid: parent.sid,
      desktop: false,
      busy: 0,
      granted: parent.granted,
      shown: () => w.targets.get(id)?.url ?? '',
      tab: parent.tab ?? t.openerId,
      openerOrigin: httpOrigin(w.targets.get(t.openerId)?.url ?? ''),
    };
    w.guards.set(id, g);
    return g;
  }

  function closeTarget(s: CDPSession, id: string): void {
    within(s.send('Target.closeTarget', { targetId: id }), 'close a window').catch(() => {});
  }

  function decide(s: CDPSession, w: Watch, e: Paused, origin: string): void {
    const g = guardOf(w, e.frameId);
    const go = !g || decided(g, origin);
    answer(s, e, go);
    // a window that was stopped before it showed any page is of no use to anyone
    if (!go && g?.tab && !httpOrigin(g.shown())) closeTarget(s, e.frameId);
  }

  function onPaused(s: CDPSession, w: Watch, e: Paused): void {
    const origin = httpOrigin(e.request.url);
    if (!origin) {
      answer(s, e, true);
      return;
    }
    if (w.targets.has(e.frameId)) {
      decide(s, w, e, origin);
      return;
    }
    // a frame that is no target of its own is a sub-frame, whose loads are not checked
    within(s.send('Target.getTargetInfo', { targetId: e.frameId }), 'look up a frame').then(
      ({ targetInfo: t }) => {
        w.targets.set(t.targetId, { type: t.type, openerId: t.openerId, url: t.url });
        decide(s, w, e, origin);
      },
      (err) => answer(s, e, /no target/i.test(errText(err))),
    );
  }

  /**
   * Pauses every page load in the headless browser, new windows included, until the guard has looked at it.
   * On the browser target the first request of a new window is caught without routing the context, which would turn off the HTTP cache.
   */
  async function watchHeadless(ctx: PWContext): Promise<Watch> {
    const browser = ctx.browser();
    if (!browser) throw new Error('The headless browser cannot be guarded, so no page is loaded.');
    const s = await openSession(browser.newBrowserCDPSession(), 'open a browser session');
    const w: Watch = { targets: new Map(), guards: new Map() };
    const seen = (t: { targetId: string; type: string; openerId?: string; url: string }) =>
      w.targets.set(t.targetId, { type: t.type, openerId: t.openerId, url: t.url });
    s.on('Target.targetCreated', (e) => {
      seen(e.targetInfo);
      // bound now, while the page that opened it is still there to say whose window it is
      if (e.targetInfo.openerId) guardOf(w, e.targetInfo.targetId);
    });
    s.on('Target.targetInfoChanged', (e) => {
      const id = e.targetInfo.targetId;
      const from = w.targets.get(id)?.url ?? '';
      seen(e.targetInfo);
      const g = w.guards.get(id);
      if (!g) return;
      committed(g, from, e.targetInfo.url, () => {
        if (g.page) g.page.goto('about:blank').catch(() => {});
        else closeTarget(s, id);
      });
    });
    s.on('Target.targetDestroyed', (e) => {
      w.targets.delete(e.targetId);
      w.guards.delete(e.targetId);
      // the windows a tab's pages opened go with the tab
      for (const [id, g] of w.guards) if (g.tab === e.targetId) closeTarget(s, id);
    });
    s.on('Fetch.requestPaused', (e) => onPaused(s, w, e));
    try {
      await within(s.send('Target.setDiscoverTargets', { discover: true }), 'list the pages');
      await within(s.send('Fetch.enable', docPatterns), 'intercept page loads');
      return w;
    } catch (e) {
      await s.detach().catch(() => {});
      throw e;
    }
  }

  function watch(ctx: PWContext): Promise<Watch> {
    let p = watches.get(ctx);
    if (!p) {
      const made = watchHeadless(ctx);
      made.catch(() => watches.delete(ctx));
      watches.set(ctx, made);
      p = made;
    }
    return p;
  }

  function targetOf(page: PWPage): Promise<string> {
    let p = targetIds.get(page);
    if (!p) {
      const made = (async () => {
        const s = await openSession(page.context().newCDPSession(page), 'open a page session');
        try {
          return (await within(s.send('Target.getTargetInfo'), 'identify the page')).targetInfo.targetId;
        } finally {
          await s.detach().catch(() => {});
        }
      })();
      made.catch(() => targetIds.delete(page));
      targetIds.set(page, made);
      p = made;
    }
    return p;
  }

  /** Pauses every page load of a desktop view's main frame, redirects included, until the guard has looked at it. */
  async function intercept(g: DesktopGuard): Promise<CDPSession> {
    const s = await openSession(g.page.context().newCDPSession(g.page), 'open a page session');
    try {
      const main = (await within(s.send('Target.getTargetInfo'), 'identify the page')).targetInfo.targetId;
      s.on('Fetch.requestPaused', (e) => {
        const origin = e.frameId === main ? httpOrigin(e.request.url) : null;
        answer(s, e, !origin || decided(g, origin));
      });
      await within(s.send('Fetch.enable', docPatterns), 'intercept page loads');
      return s;
    } catch (e) {
      await s.detach().catch(() => {});
      throw e;
    }
  }

  function startFetch(g: DesktopGuard): Promise<CDPSession> {
    if (!g.fetch) {
      const p = intercept(g);
      g.fetch = p;
      p.catch(() => {
        if (g.fetch === p) g.fetch = undefined;
      });
    }
    return g.fetch;
  }

  function release(g: DesktopGuard): Promise<void> {
    const s = g.fetch;
    g.fetch = undefined;
    return s ? s.then((x) => x.detach()).catch(() => {}) : Promise.resolve();
  }

  /** Takes a desktop view off a page it showed without a page load the guard let through, while a tool runs on it. */
  function watchDesktop(page: PWPage): void {
    page.on('framenavigated', (frame) => {
      const g = desktopGuards.get(page);
      if (!g || frame !== page.mainFrame()) return;
      const from = g.url;
      g.url = frame.url();
      if (g.busy > 0) committed(g, from, g.url, () => void page.goto('about:blank').catch(() => {}));
    });
  }

  async function holdDesktop<T>(sid: string, page: PWPage, fn: () => Promise<T>): Promise<T> {
    let g = desktopGuards.get(page);
    if (!g || g.sid !== sid) {
      if (g) await release(g);
      else watchDesktop(page);
      g = { sid, page, desktop: true, busy: 0, granted: new Set(), shown: () => page.url(), url: page.url() };
      desktopGuards.set(page, g);
      pageGuards.set(page, g);
    }
    const guard = g;
    guard.busy++;
    try {
      await startFetch(guard);
      return await fn();
    } finally {
      // a desktop view is intercepted only while a tool runs on it, so the user's own browsing is left alone
      if (--guard.busy === 0) await release(guard);
    }
  }

  async function holdHeadless<T>(sid: string, page: PWPage, fn: () => Promise<T>): Promise<T> {
    const w = await watch(page.context());
    const id = await targetOf(page);
    if (!w.guards.has(id)) {
      const g: PageGuard = { sid, desktop: false, busy: 0, granted: new Set(), shown: () => page.url(), page };
      w.guards.set(id, g);
      pageGuards.set(page, g);
    }
    return fn();
  }

  return {
    hold: (sid, tab, fn) => (tab.desktop ? holdDesktop(sid, tab.page, fn) : holdHeadless(sid, tab.page, fn)),
    grant(page, origin) {
      pageGuards.get(page)?.granted.add(origin);
    },
    stopped: (sid) => stops.has(sid),
    orStopped(sid, p) {
      if (stops.has(sid)) {
        p.catch(() => {});
        return Promise.resolve(false);
      }
      let ctl = stopSignals.get(sid);
      if (!ctl) {
        ctl = new AbortController();
        stopSignals.set(sid, ctl);
      }
      const { signal } = ctl;
      const stopped = new Promise<false>((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true }));
      return Promise.race([p, stopped]).catch((e) => {
        if (!stops.has(sid)) throw e;
        return false as const;
      });
    },
    takeStopped(sid) {
      const s = stops.get(sid);
      stops.delete(sid);
      stopSignals.delete(sid);
      return { held: [...(s?.held ?? [])], left: [...(s?.left ?? [])] };
    },
  };
}
