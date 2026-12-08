// The bridge desktop/preload.cjs exposes; absent in a normal browser.
// desktop/tsconfig.json checks preload.cjs and main.cjs against these types, so the two sides cannot drift apart.
interface EzaiBrowserTabs {
  active: string | null;
  tabs: { id: string; url: string; title: string }[];
}
interface EzaiBrowserAttached extends EzaiBrowserTabs {
  tabId: string;
  targetId: string;
  cdpPort: number;
}
interface EzaiBrowserState {
  sid: string;
  tabId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}
interface EzaiDesktopBrowser {
  attach(sid: string, tabId?: string): Promise<EzaiBrowserAttached>;
  bounds(sid: string, rect: EzaiRect | null): void;
  nav(sid: string, action: string, url?: string): Promise<void>;
  tabs(sid: string): Promise<EzaiBrowserTabs>;
  newTab(sid: string, url?: string, tabId?: string): Promise<string>;
  activate(sid: string, tabId: string): Promise<void>;
  closeTab(sid: string, tabId: string): Promise<void>;
  close(sid: string): Promise<void>;
  onTabs(fn: (state: EzaiBrowserTabs & { sid: string }) => void): () => void;
  onState(fn: (state: EzaiBrowserState) => void): () => void;
}

interface EzaiDesktop {
  version: number;
  window: { close(): void; fullscreen(): void } | null;
  /** Absent in a desktop app too old to update itself. */
  relaunch?(): void;
  browser: EzaiDesktopBrowser;
}

// IPC between desktop/preload.cjs and desktop/main.cjs
/** In CSS px of the app window. */
type EzaiRect = { x: number; y: number; width: number; height: number };
/** ipcRenderer.invoke to ipcMain.handle. */
interface EzaiInvokeChannels {
  'ezai:browser-attach': (sid: string, tabId?: string) => EzaiBrowserAttached;
  'ezai:browser-tabs': (sid: string) => EzaiBrowserTabs;
  'ezai:browser-new-tab': (sid: string, url?: string, tabId?: string) => string;
  'ezai:browser-activate': (sid: string, tabId: string) => void;
  'ezai:browser-close-tab': (sid: string, tabId: string) => void;
  'ezai:browser-nav': (sid: string, action: string, url?: string) => void;
  'ezai:browser-close': (sid: string) => void;
}
/** ipcRenderer.send to ipcMain.on. */
interface EzaiSendChannels {
  'ezai:browser-bounds': (sid: string, rect: EzaiRect | null) => void;
  'ezai:window': (action: 'close' | 'fullscreen') => void;
  'ezai:relaunch': () => void;
}
/** webContents.send to ipcRenderer.on. */
interface EzaiPushChannels {
  'ezai:browser-tabs': EzaiBrowserTabs & { sid: string };
  'ezai:browser-state': EzaiBrowserState;
}
/** Channel arguments as the main process gets them: unchecked, since a renderer sent them. */
type EzaiUntrusted<F extends (...args: never[]) => unknown> = EzaiUnknowns<Parameters<F>>;
type EzaiUnknowns<T extends unknown[]> = { [I in keyof T]: unknown };

interface Window {
  ezaiDesktop?: EzaiDesktop;
}
