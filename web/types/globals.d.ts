// The bridge desktop/preload.cjs exposes; absent in a normal browser.
// desktop/tsconfig.json checks preload.cjs and main.cjs against these types, so the two sides cannot drift apart.
/** An alert or confirm a page waits on; the panel shows it in place of the view. */
interface EzaiBrowserDialog {
  id: number;
  type: 'alert' | 'confirm';
  message: string;
  origin: string;
}
interface EzaiBrowserTabs {
  active: string | null;
  tabs: { id: string; url: string; title: string; dialog?: EzaiBrowserDialog | null }[];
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
/** `missing`: there is no Chrome on this computer. */
type EzaiLoginResult = 'done' | 'cancelled' | 'missing' | 'failed';
interface EzaiDesktopBrowser {
  attach(sid: string, tabId?: string): Promise<EzaiBrowserAttached>;
  bounds(sid: string, rect: EzaiRect | null): void;
  nav(sid: string, action: string, url?: string): Promise<void>;
  tabs(sid: string): Promise<EzaiBrowserTabs>;
  newTab(sid: string, url?: string, tabId?: string): Promise<string>;
  activate(sid: string, tabId: string): Promise<void>;
  closeTab(sid: string, tabId: string): Promise<void>;
  close(sid: string): Promise<void>;
  /** The sessions that exist; the app forgets the saved tabs of the others. Absent in a desktop app from before it kept tabs. */
  keep?(sids: string[]): void;
  /** Absent in a desktop app from before the panel showed page dialogs. */
  answerDialog?(sid: string, tabId: string, id: number, accept: boolean): Promise<void>;
  /** Opens the active tab's page in Chrome to sign in there; resolves once that window is done with. Absent in an older desktop app. */
  login?(sid: string): Promise<EzaiLoginResult>;
  /** Ends it: true takes the login over, false drops it. */
  endLogin?(ok: boolean): Promise<void>;
  onTabs(fn: (state: EzaiBrowserTabs & { sid: string }) => void): () => void;
  onState(fn: (state: EzaiBrowserState) => void): () => void;
}

interface EzaiDesktop {
  version: number;
  window: { close(): void; fullscreen(): void } | null;
  /** Absent in a desktop app too old to update itself. */
  relaunch?(): void;
  /** macOS: starts the system's dictation in the focused field; resolves false where there is none. Absent elsewhere and in older apps. */
  /** `stop` ends a dictation the app started. */
  dictate?(stop?: boolean): Promise<boolean>;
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
  'ezai:browser-login': (sid: string) => EzaiLoginResult;
  'ezai:browser-login-end': (ok: boolean) => void;
  'ezai:browser-dialog': (sid: string, tabId: string, id: number, accept: boolean) => void;
  'ezai:dictate': (stop?: boolean) => boolean;
}
/** ipcRenderer.send to ipcMain.on. */
interface EzaiSendChannels {
  'ezai:browser-bounds': (sid: string, rect: EzaiRect | null) => void;
  'ezai:browser-keep': (sids: string[]) => void;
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

// The Web Speech API as the voice button uses it; Safari and Chrome name the constructor webkitSpeechRecognition.
interface EzSpeechResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: { transcript: string };
}
interface EzSpeechRecognition extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { results: ArrayLike<EzSpeechResult> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type EzSpeechRecognitionCtor = new () => EzSpeechRecognition;

/**
 * What the script in index.html does until the app is on screen. It stands apart from the app, so it works when the app does not
 * arrive: the page then waits for the daemon and loads itself again, a few times, and says so instead of staying black.
 */
interface EzaiStart {
  /** Resolves once every stylesheet is in. */
  styles: Promise<void>;
  say(kind: 'slow' | 'offline'): void;
  done(): void;
  fail(reason: string): void;
}

interface Window {
  ezaiStart?: EzaiStart;
  ezaiDesktop?: EzaiDesktop;
  SpeechRecognition?: EzSpeechRecognitionCtor;
  webkitSpeechRecognition?: EzSpeechRecognitionCtor;
}

// What an AudioWorklet module sees (core/pcm-worklet.js); lib.dom has only the main thread's side.
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;
declare const sampleRate: number;
