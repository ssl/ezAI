// The browser.* ops: the desktop app binds and unbinds its views, clients switch and close tabs.
import { S } from '../../../../protocol/schema.ts';
import type { App } from '../../core/app.ts';
import { ProtoErr } from '../../core/app.ts';
import { type BrowserConnections, pageByTarget } from './connections.ts';
import type { BrowserTabs } from './tabs.ts';

export function registerBrowserOps(app: App, tabs: BrowserTabs, connections: BrowserConnections): void {
  const sidP = { id: S.str({ minLength: 1, maxLength: 64 }) };
  const tabP = { tabId: S.optStr({ minLength: 1, maxLength: 64 }) };
  const mustSession = (id: string) => {
    if (!app.service('sessions').has(id)) throw new ProtoErr('not_found', `unknown session ${id}`);
  };
  app.op('browser.bind', {
    scope: 'sessions',
    params: S.obj({
      ...sidP,
      ...tabP,
      targetId: S.str({ minLength: 1, maxLength: 128 }),
      cdpPort: S.int({ minimum: 1024, maximum: 65535 }),
    }),
    audit: (p: { id: string }) => `bind desktop browser to session ${p.id}`,
    handler: async (p: { id: string; tabId?: string; targetId: string; cdpPort: number }) => {
      mustSession(p.id);
      const br = await connections.desktop(p.cdpPort).catch((e) => {
        throw new ProtoErr('unavailable', `desktop app not reachable over CDP: ${e?.message ?? e}`);
      });
      const page = await pageByTarget(br, p.targetId);
      if (!page) throw new ProtoErr('not_found', 'desktop browser view not found');
      const id = p.tabId ?? 'main';
      await tabs.bindDesktop(p.id, id, page);
      return { url: page.url(), tabId: id };
    },
  });
  app.op('browser.unbind', {
    scope: 'sessions',
    params: S.obj({ ...sidP, ...tabP }),
    handler: (p: { id: string; tabId?: string }) => {
      tabs.unbindDesktop(p.id, p.tabId);
      return {};
    },
  });
  app.op('browser.hello', {
    scope: 'sessions',
    handler: () => {
      tabs.desktopHello();
      return {};
    },
  });
  app.op('browser.activate', {
    scope: 'sessions',
    params: S.obj({ ...sidP, tabId: S.str({ minLength: 1, maxLength: 64 }) }),
    handler: (p: { id: string; tabId: string }) => {
      mustSession(p.id);
      if (!tabs.activate(p.id, p.tabId)) throw new ProtoErr('not_found', `no tab ${p.tabId} in session ${p.id}`);
      return {};
    },
  });
  app.op('browser.close', {
    scope: 'sessions',
    params: S.obj({ ...sidP }),
    handler: async (p: { id: string }) => {
      mustSession(p.id);
      await tabs.close(p.id);
      return {};
    },
  });
}
