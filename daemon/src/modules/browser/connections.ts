// The two browsers behind the side browser: ezAI's own headless Chrome and the CDP connection to the desktop app's views.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ezaiHome } from '../../core/config.ts';

export type PWBrowser = import('playwright-core').Browser;
export type PWContext = import('playwright-core').BrowserContext;
export type PWPage = import('playwright-core').Page;

const VIEWPORT = { width: 1280, height: 800 };

export interface BrowserConnections {
  /** Headless fallback browser (only started when Claude needs a browser and no desktop view is bound). */
  headless(): Promise<PWContext>;
  /** The desktop app's browser, reached over CDP on 127.0.0.1. */
  desktop(port: number): Promise<PWBrowser>;
  close(): Promise<void>;
}

/**
 * Turns off preloading ("Preload pages") in the profile at `dir`.
 * A page Chrome loaded ahead for speculation rules is shown without a request the guard can pause, and no launch flag turns that off.
 */
export function turnOffPreloading(dir: string): void {
  const folder = join(dir, 'Default');
  const file = join(folder, 'Preferences');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  let prefs: Record<string, unknown> = {};
  try {
    const read: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (read && typeof read === 'object' && !Array.isArray(read)) prefs = read as Record<string, unknown>;
  } catch {
    /* no profile yet, or one Chrome could not read either */
  }
  const net = prefs.net && typeof prefs.net === 'object' ? prefs.net : {};
  prefs.net = { ...net, network_prediction_options: 2 };
  writeFileSync(file, JSON.stringify(prefs), { mode: 0o600 });
}

/** The installed Chrome first, Playwright's Chromium when there is none. Tests pick Playwright's full Chromium ('chromium'), never the machine's Chrome. */
export const headlessLaunch = { channel: 'chrome' };

/** `onGone` is told when the pages of one kind are gone: the headless browser closed, or the desktop app disconnected. */
export function createConnections(onGone: (kind: 'headless' | 'desktop') => void): BrowserConnections {
  let ctxP: Promise<PWContext> | null = null;
  const desktops = new Map<number, Promise<PWBrowser>>(); // cdpPort -> connection to the desktop app

  return {
    headless() {
      if (!ctxP) {
        ctxP = (async () => {
          const { chromium } = await import('playwright-core');
          const dir = join(ezaiHome(), 'browser');
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          turnOffPreloading(dir);
          const opts = { headless: true, viewport: VIEWPORT, deviceScaleFactor: 1 };
          const { channel } = headlessLaunch;
          let ctx: PWContext;
          try {
            ctx = await chromium.launchPersistentContext(dir, { ...opts, channel });
          } catch {
            ctx = await chromium.launchPersistentContext(dir, opts);
          } // Playwright's own Chromium
          ctx.on('close', () => {
            ctxP = null;
            onGone('headless');
          });
          return ctx;
        })();
        ctxP.catch(() => {
          ctxP = null;
        });
      }
      return ctxP;
    },

    desktop(port) {
      let b = desktops.get(port);
      if (!b) {
        b = (async () => {
          const { chromium } = await import('playwright-core');
          const br = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 });
          br.on('disconnected', () => {
            desktops.delete(port);
            onGone('desktop');
          });
          return br;
        })();
        desktops.set(port, b);
        b.catch(() => desktops.delete(port));
      }
      return b;
    },

    async close() {
      if (ctxP) {
        const c = await ctxP.catch(() => null);
        await c?.close().catch(() => {});
      }
      // only disconnect: for a connectOverCDP browser close() never closes the app's browser
      for (const b of desktops.values()) {
        const br = await b.catch(() => null);
        await br?.close().catch(() => {});
      }
    },
  };
}

/** Finds the Playwright page of a CDP target (the desktop view of one session). */
export async function pageByTarget(br: PWBrowser, targetId: string): Promise<PWPage | null> {
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const ctx of br.contexts())
      for (const page of ctx.pages()) {
        try {
          const s = await ctx.newCDPSession(page);
          const info = await s.send('Target.getTargetInfo');
          await s.detach().catch(() => {});
          if (info.targetInfo.targetId === targetId) return page;
        } catch {
          /* page went away */
        }
      }
    await new Promise((r) => setTimeout(r, 100)); // a fresh view may need a moment to show up
  }
  return null;
}
