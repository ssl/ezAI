// Side browser for Claude (mcp__browser__*): the session's Electron view in the desktop app, driven over CDP, or else a headless Chrome of ezAI's own. Nothing here touches the user's own Chrome profile.

import type { App, Module } from '../core/app.ts';
import { buildBrowserMcp, READ_ONLY_BROWSER_TOOLS, type ToolResult } from '../sessions/browser-tools.ts';
import { createConnections, type PWPage } from './browser/connections.ts';
import { createDialogs } from './browser/dialogs.ts';
import { registerBrowserOps } from './browser/ops.ts';
import { createTabs } from './browser/tabs.ts';
import { createToolCaller } from './browser/tools.ts';

export interface BrowserService {
  /** In-process MCP server with browser tools bound to this session's tab. */
  mcpServer(sid: string): Promise<unknown>;
  /** `name` is one from sessions/browser-tools.ts; `args` is checked against the tool's shape. */
  callTool(sid: string, name: string, args: unknown): Promise<ToolResult>;
  /** Tools Claude may use without asking in every mode: the ones that only look at the current page. */
  autoAllowed: string[];
  close(sid: string): Promise<void>;
  isDesktop(sid: string): boolean;
  /** The page Claude's tools act on right now (the active tab; a headless one is made when there is none). */
  currentPage(sid: string): Promise<PWPage>;
  /** Tab ids of the session (desktop and headless), active one flagged. */
  tabList(sid: string): Array<{ id: string; active: boolean; desktop: boolean; url: string }>;
}

export const browserModule: Module = {
  name: 'browser',
  init(app: App) {
    // the callback only runs once a browser is up, long after `tabs` exists
    const connections = createConnections((kind) => tabs.dropAll(kind === 'desktop'), { channel: app.engines.browserChannel });
    const dialogs = createDialogs();
    const tabs = createTabs(app, () => connections.headless(), dialogs);
    app.onStop(() => connections.close());

    app.bus.on('session.deleted', (e: { id: string }) => {
      void tabs.close(e.id);
    });
    registerBrowserOps(app, tabs, connections);

    const callTool = createToolCaller(app, tabs, dialogs);

    app.services.browser = {
      autoAllowed: READ_ONLY_BROWSER_TOOLS,
      close: (sid) => tabs.close(sid),
      isDesktop: (sid) => tabs.hasDesktop(sid),
      currentPage: async (sid) => (await tabs.current(sid)).page,
      tabList: (sid) => {
        const x = tabs.get(sid);
        return x ? [...x.tabs.values()].map((t) => ({ id: t.id, active: x.active === t.id, desktop: t.desktop, url: t.page.url() })) : [];
      },
      callTool,
      mcpServer: (sid) => buildBrowserMcp((name, args) => callTool(sid, name, args)),
    };
  },
};
