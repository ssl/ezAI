// The two browsers behind the side browser: ezAI's own headless Chrome and the CDP connection to the desktop app's views.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ezaiHome } from '../../core/config.ts';
import { startCdpRelay } from './cdp-relay.ts';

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

/** How long one try to connect to the desktop app may take. */
export const CDP_ATTEMPT_MS = 10_000;
/** A failed try is tried again after 0.5 s, 1 s, 2 s, … until this much time has gone by. */
export const CDP_RETRY_MS = 30_000;
const CDP_FIRST_DELAY_MS = 500;

/** Nothing listens on the port: the app is not running, so trying again would not help. */
class Refused extends Error {}

/** One try: the app's browser endpoint, through a relay of our own (cdp-relay.ts). */
async function connectOnce(port: number, attemptMs: number): Promise<PWBrowser> {
  const { chromium } = await import('playwright-core');
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(attemptMs) });
  } catch (e) {
    const code = (e as { cause?: { code?: string } })?.cause?.code;
    if (code === 'ECONNREFUSED') throw new Refused(`nothing listens on 127.0.0.1:${port}`);
    throw e;
  }
  const ws = ((await res.json()) as { webSocketDebuggerUrl?: unknown }).webSocketDebuggerUrl;
  if (typeof ws !== 'string') throw new Error('the app did not name its browser endpoint');
  const left = () => Math.max(1, attemptMs - (Date.now() - started));
  const relay = await startCdpRelay(ws, { openMs: left() });
  try {
    const br = await chromium.connectOverCDP(relay.url, { timeout: left() });
    br.on('disconnected', relay.close);
    return br;
  } catch (e) {
    relay.close();
    throw e;
  }
}

/**
 * `onGone` is told when the pages of one kind are gone: the headless browser closed, or the desktop app disconnected.
 * The times are for tests.
 */
export function createConnections(
  onGone: (kind: 'headless' | 'desktop') => void,
  { attemptMs = CDP_ATTEMPT_MS, retryMs = CDP_RETRY_MS, firstDelayMs = CDP_FIRST_DELAY_MS } = {},
): BrowserConnections {
  let ctxP: Promise<PWContext> | null = null;
  const desktops = new Map<number, Promise<PWBrowser>>(); // cdpPort -> connection to the desktop app
  /** Ends the waits between tries, so `close` does not wait out the retries. */
  const closing = new AbortController();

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
          const end = Date.now() + retryMs;
          let br: PWBrowser | undefined;
          for (let delay = firstDelayMs; !br; delay *= 2) {
            br = await connectOnce(port, attemptMs).catch(async (e) => {
              if (e instanceof Refused || Date.now() + delay > end) throw e;
              await sleep(delay, undefined, { signal: closing.signal }).catch(() => {
                throw e;
              });
              return undefined;
            });
          }
          // the app's panel shows a view's dialogs to the user; Playwright would dismiss those of a view no session has bound yet
          for (const ctx of br.contexts()) ctx.on('dialog', () => {});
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
      closing.abort();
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
