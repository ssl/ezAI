// What Claude's browser tools (mcp__browser__*) do on one session's tabs; their names and argument shapes are in sessions/browser-tools.ts.
import type { z } from 'zod';
import type { App } from '../../core/app.ts';
import { errText } from '../../lib/errors.ts';
import {
  type BrowserToolName,
  type BrowserToolSpecs,
  browserToolSpecs,
  browserUrl,
  httpOrigin,
  type ToolResult,
} from '../../sessions/browser-tools.ts';
import type { PWPage } from './connections.ts';
import type { Dialogs } from './dialogs.ts';
import { createNavigationGuard, type NavigationGuard, type Stops } from './guard.ts';
import type { BrowserTabs, Tab } from './tabs.ts';

type Zod = typeof z;

const textOf = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] });

async function snapshot(pg: PWPage): Promise<string> {
  const aria = await pg
    .locator('body')
    .ariaSnapshot({ timeout: 10_000 })
    .catch(() => '');
  const s = `URL: ${pg.url()}\nTitle: ${await titleOf(pg)}\n\n${aria}`;
  return s.length > 60_000 ? `${s.slice(0, 60_000)}\n…(truncated)` : s;
}

/** The element a tool call points at; null when it only gave coordinates (or nothing). */
function target(pg: PWPage, a: { role?: string; name?: string; text?: string; selector?: string }) {
  if (a.selector) return pg.locator(a.selector).first();
  if (a.role) return pg.getByRole(a.role as Parameters<PWPage['getByRole']>[0], a.name ? { name: a.name } : {}).first();
  if (a.text) return pg.getByText(a.text, { exact: false }).first();
  return null;
}

/** What the tools of one session share. */
interface ToolEnv {
  app: App;
  tabs: BrowserTabs;
  sid: string;
  guard: NavigationGuard;
  dialogs: Dialogs;
  /** Runs `fn` on the page of the active tab; see createToolCaller. */
  run<T>(fn: (pg: PWPage) => Promise<T>): Promise<T>;
}

/** The title of a page; a page whose script is held up (by a dialog the user has not answered yet) has none. */
async function titleOf(pg: PWPage): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(''), 2_000);
  });
  return Promise.race([pg.title().catch(() => ''), late]).finally(() => clearTimeout(timer));
}

async function listTabs({ tabs, sid }: ToolEnv): Promise<string> {
  const x = tabs.get(sid);
  if (!x?.tabs.size) return 'No tabs open yet. Use navigate or new_tab.';
  const rows = await Promise.all(
    [...x.tabs.values()].map(
      async (t) => `${x.active === t.id ? '*' : ' '} ${t.id}  ${(await titleOf(t.page)) || '(untitled)'}  ${t.page.url()}`,
    ),
  );
  return `Open tabs (* = the tab your tools act on):\n${rows.join('\n')}`;
}

/** Loads `url` and answers its snapshot; the guard stops a redirect to an origin the session has not allowed. */
async function load(guard: NavigationGuard, sid: string, pg: PWPage, url: string, prefix = ''): Promise<ToolResult> {
  const target = browserUrl(url);
  const origin = httpOrigin(target);
  if (origin) guard.grant(pg, origin);
  await guard.orStopped(sid, pg.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 }));
  return textOf(`${prefix}${await snapshot(pg)}`);
}

type ToolImpl = (raw: unknown) => Promise<ToolResult>;

/** The tools of one session by name; each checks its arguments against the tool's shape before it runs. */
function toolImpls(z: Zod, specs: BrowserToolSpecs, env: ToolEnv): Record<BrowserToolName, ToolImpl> {
  const { app, tabs, sid, guard, dialogs, run } = env;
  const bind =
    <S extends z.ZodRawShape>(spec: { shape: S }, fn: (a: z.infer<z.ZodObject<S>>) => Promise<ToolResult>): ToolImpl =>
    (raw) =>
      fn(z.object(spec.shape).parse(raw));
  return {
    // tools that act on the page of the current tab
    navigate: bind(specs.navigate, async ({ url }) => run((pg) => load(guard, sid, pg, url))),
    snapshot: bind(specs.snapshot, async () => textOf(await run(snapshot))),
    screenshot: bind(specs.screenshot, async () => {
      const b = await run((pg) => pg.screenshot({ type: 'jpeg', quality: 70 }));
      return { content: [{ type: 'image', data: b.toString('base64'), mimeType: 'image/jpeg' }] };
    }),
    click: bind(specs.click, async (a) =>
      textOf(
        await run(async (pg) => {
          const loc = target(pg, a);
          if (loc) await loc.click({ timeout: 10_000 });
          else if (a.x != null && a.y != null) await pg.mouse.click(a.x, a.y);
          else throw new Error('give role/name, text, selector or x,y');
          await guard.orStopped(sid, pg.waitForLoadState('domcontentloaded', { timeout: 10_000 })).catch(() => {});
          return snapshot(pg);
        }),
      ),
    ),
    type: bind(specs.type, async (a) =>
      textOf(
        await run(async (pg) => {
          const loc = target(pg, a);
          if (loc) await loc.fill(a.value, { timeout: 10_000 });
          else await pg.keyboard.type(a.value);
          if (a.submit) {
            await pg.keyboard.press('Enter');
            await guard.orStopped(sid, pg.waitForLoadState('domcontentloaded', { timeout: 10_000 })).catch(() => {});
          }
          return snapshot(pg);
        }),
      ),
    ),
    press: bind(specs.press, async ({ key }) => {
      await run((pg) => pg.keyboard.press(key));
      return textOf(`pressed ${key}`);
    }),
    scroll: bind(specs.scroll, async ({ dy }) => {
      await run((pg) => pg.mouse.wheel(0, dy));
      return textOf('scrolled');
    }),
    back: bind(specs.back, async () =>
      textOf(
        await run(async (pg) => {
          await guard.orStopped(sid, pg.goBack({ timeout: 15_000 })).catch(() => {});
          return snapshot(pg);
        }),
      ),
    ),
    wait: bind(specs.wait, async ({ text, ms }) =>
      textOf(
        await run(async (pg) => {
          if (text) await guard.orStopped(sid, pg.getByText(text).first().waitFor({ timeout: 30_000 }));
          else await pg.waitForTimeout(Math.min(ms ?? 1000, 30_000));
          return snapshot(pg);
        }),
      ),
    ),
    dialog: bind(specs.dialog, async ({ accept, text }) => {
      dialogs.arm(sid, accept, text);
      // one left open on the current tab is answered now
      if (tabs.get(sid)?.tabs.size) await run(async () => {});
      if (!dialogs.armed(sid)) return textOf(await run(snapshot));
      return textOf(
        `The next confirm, prompt or leave-page dialog during your next browser tool call will be ${accept ? 'accepted' : 'dismissed'}.`,
      );
    }),
    // tools that open, switch and close the session's tabs
    tabs: bind(specs.tabs, async () => textOf(await listTabs(env))),
    new_tab: bind(specs.new_tab, async ({ url }) => {
      const tab: Tab = tabs.hasDesktop(sid) ? await tabs.requestDesktopTab(sid) : await tabs.newHeadless(sid);
      tabs.activate(sid, tab.id);
      app.emit('browser.active', { sid, tabId: tab.id }, 'sessions');
      const opened = `Opened tab ${tab.id}.\n\n`;
      return guard.hold(sid, tab, () =>
        dialogs.during(tab.page, async () =>
          url ? load(guard, sid, tab.page, url, opened) : textOf(`${opened}${await snapshot(tab.page)}`),
        ),
      );
    }),
    switch_tab: bind(specs.switch_tab, async ({ id }) => {
      const tab = tabs.get(sid)?.tabs.get(id);
      if (!tab || !tabs.activate(sid, id)) throw new Error(`no tab ${id}\n${await listTabs(env)}`);
      app.emit('browser.active', { sid, tabId: id }, 'sessions');
      await tab.page.bringToFront().catch(() => {});
      return textOf(await dialogs.during(tab.page, () => snapshot(tab.page)));
    }),
    close_tab: bind(specs.close_tab, async ({ id }) => {
      const x = tabs.get(sid);
      const tid = id ?? x?.active;
      const t = tid ? x?.tabs.get(tid) : undefined;
      if (!t) throw new Error(`no such tab\n${await listTabs(env)}`);
      tabs.drop(sid, t.id);
      if (t.desktop) app.emit('browser.wantClose', { sid, tabId: t.id }, 'sessions');
      else await t.page.close().catch(() => {});
      const now = tabs.get(sid)?.active;
      if (now) app.emit('browser.active', { sid, tabId: now }, 'sessions');
      return textOf(`Closed ${t.id}.\n${await listTabs(env)}`);
    }),
  };
}

/** Says what the guard stopped, each sentence starting with `subject`. */
function stopsText(s: Stops, subject: string): string {
  const out: string[] = [];
  if (s.held.length)
    out.push(
      `${subject} tried to go on to ${s.held.join(', ')}, which this session has not allowed, so it was stopped before anything was sent there.`,
    );
  if (s.left.length)
    out.push(
      `${subject} showed ${s.left.join(', ')}, which this session has not allowed, without a page load the guard could check first (a preloaded or cached page), so it was taken off that page.`,
    );
  return out.join(' ');
}

/** Rejects for an unknown tool, arguments that do not fit, or a failed action. */
export function createToolCaller(
  app: App,
  tabs: BrowserTabs,
  dialogs: Dialogs,
): (sid: string, name: string, args: unknown) => Promise<ToolResult> {
  // zod is only loaded once a browser tool is used
  let loaded: Promise<{ z: Zod; specs: BrowserToolSpecs }> | undefined;
  const load = () => {
    loaded ??= import('zod').then(({ z }) => ({ z, specs: browserToolSpecs(z) }));
    return loaded;
  };
  const guard = createNavigationGuard(app);
  return async (sid, name, args) => {
    const { z, specs } = await load();
    const isTool = (n: string): n is BrowserToolName => Object.hasOwn(specs, n);
    if (!isTool(name)) throw new Error(`unknown browser tool ${name}`);
    // if the tab disappears under a call (the desktop view took over, or it was closed) the call is retried, at most twice, on the active tab
    const run = async <T>(fn: (pg: PWPage) => Promise<T>): Promise<T> => {
      for (let attempt = 0; ; attempt++) {
        const tab = await tabs.current(sid);
        const pg = tab.page;
        try {
          return await guard.hold(sid, tab, () => dialogs.during(pg, () => fn(pg)));
        } catch (e) {
          const gone = pg.isClosed() || /has been closed|Target closed|Target page|detached|disconnected/i.test(errText(e));
          if (attempt < 2 && gone) {
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          throw e;
        }
      }
    };
    // a page that moved on by itself since the last call is reported, but does not fail or cut short this one
    const earlierNote = stopsText(guard.takeStopped(sid), 'Since your last browser tool call a page');
    const res = await dialogs
      .call(sid, () => toolImpls(z, specs, { app, tabs, sid, guard, dialogs, run })[name](args))
      .catch((e) => {
        if (guard.stopped(sid)) return null;
        const notes = [earlierNote, ...dialogs.take(sid)].filter(Boolean);
        if (notes.length) throw new Error(`${notes.join('\n')}\n${errText(e)}`);
        throw e;
      });
    const stopped = stopsText(guard.takeStopped(sid), 'The page');
    const before = [earlierNote, ...dialogs.take(sid)].filter(Boolean).map((text) => ({ type: 'text' as const, text }));
    if (!stopped && res) return before.length ? { ...res, content: [...before, ...res.content] } : res;
    const note = `${stopped} Navigate to that address yourself if it is needed; the user is asked first.`;
    return { content: [...before, { type: 'text', text: note }, ...(res?.content ?? [])], isError: true };
  };
}
