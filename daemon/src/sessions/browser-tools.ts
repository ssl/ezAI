// The browser tools Claude sees (mcp__browser__*). Every call goes through `call`, so the process that runs Claude Code need not own the browser.
type Zod = typeof import('zod').z;

export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
/** What a browser tool answers: plain data, so it can cross a process boundary. */
export type ToolResult = { content: ToolContent[]; isError?: boolean };

const tool = (name: string) => `mcp__browser__${name}`;
/** Tools that only look at the current page or list the tabs; they run unasked in every mode. */
export const READ_ONLY_BROWSER_TOOLS = ['snapshot', 'screenshot', 'tabs', 'scroll', 'wait'].map(tool);
/** Tools that leave or switch pages without loading one the agent names; accept-edits lets them through unasked. */
export const NAVIGATION_BROWSER_TOOLS = ['back', 'switch_tab', 'close_tab'].map(tool);
/** Tools that load a URL the agent chose; "allow for this session" holds for one origin. */
export const URL_BROWSER_TOOLS = ['navigate', 'new_tab'].map(tool);
export const isBrowserTool = (name: string): boolean => name.startsWith('mcp__browser__');

const URL_RE = /^(https?:\/\/|about:blank$)/i;
const HOST_RE = /^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/;
// a local dev server rarely speaks https; the desktop address bar reads these hosts the same way
const LOOPBACK_RE = /^(localhost|127\.0\.0\.1)(:\d+)?(\/.*)?$/i;

/** The page a navigate or new_tab call names: a URL as given, a bare host with a scheme; null when the text is a search. */
function namedPage(u: string): string | null {
  const s = u.trim();
  if (URL_RE.test(s)) return s;
  if (LOOPBACK_RE.test(s)) return `http://${s}`;
  if (HOST_RE.test(s)) return `https://${s}`;
  return null;
}

/** The URL a navigate or new_tab call loads: a bare host gets a scheme, anything else becomes a search. */
export function browserUrl(u: string): string {
  return namedPage(u) ?? `https://duckduckgo.com/?q=${encodeURIComponent(u.trim())}`;
}

/** Scheme, host and port of the page `url` names, `about:blank` for a blank page; null for a search, which names no site, and when it cannot be told. */
export function browserOrigin(url: string): string | null {
  const u = namedPage(url);
  if (u === null) return null;
  if (/^about:blank$/i.test(u)) return 'about:blank';
  return httpOrigin(u);
}

/** The origin of an http(s) URL; null for anything else. */
export function httpOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** Every browser tool, in the order Claude gets them. */
export function browserToolSpecs(z: Zod) {
  const target = {
    role: z.string().optional().describe('ARIA role from the snapshot, e.g. button, link, textbox'),
    name: z.string().optional().describe('Accessible name (with role)'),
    text: z.string().optional().describe('Visible text to match'),
    selector: z.string().optional().describe('CSS selector'),
    x: z.number().optional(),
    y: z.number().optional(),
  };
  return {
    navigate: {
      description: 'Open a URL (or search terms) in the current tab of the side browser the user watches live. Returns the page snapshot.',
      shape: { url: z.string() },
    },
    snapshot: { description: 'Accessibility snapshot (roles, names, text) of the current tab.', shape: {} },
    screenshot: { description: 'Screenshot of the visible viewport of the current tab.', shape: {} },
    click: { description: 'Click an element (role+name, text or selector) or viewport coordinates x,y.', shape: target },
    type: {
      description: 'Type text into an element (or the focused one). submit=true presses Enter after.',
      shape: { ...target, value: z.string(), submit: z.boolean().optional() },
    },
    press: { description: 'Press a key, e.g. Enter, Escape, ArrowDown, Meta+A.', shape: { key: z.string() } },
    scroll: { description: 'Scroll the page by dy pixels (positive = down).', shape: { dy: z.number() } },
    back: { description: 'Go back in history.', shape: {} },
    wait: {
      description: 'Wait for text to appear (max 30 s) or a number of ms.',
      shape: { text: z.string().optional(), ms: z.number().optional() },
    },
    dialog: {
      description:
        'Answer the next JavaScript dialog of the side browser (confirm, prompt or leave-page), or one open now: accept=true clicks OK, with text for a prompt; false cancels. Holds for your next browser tool call. Unanswered, such dialogs are dismissed and alerts accepted.',
      shape: { accept: z.boolean(), text: z.string().optional() },
    },
    tabs: { description: 'List the open tabs of the side browser and which one the other tools act on.', shape: {} },
    new_tab: {
      description: 'Open a new tab (optionally at a URL) and make it the current one. Use it to keep one page while you look at another.',
      shape: { url: z.string().optional() },
    },
    switch_tab: { description: 'Make another tab the current one (see tabs for the ids).', shape: { id: z.string() } },
    close_tab: { description: 'Close a tab (default: the current one).', shape: { id: z.string().optional() } },
  };
}

export type BrowserToolSpecs = ReturnType<typeof browserToolSpecs>;
export type BrowserToolName = keyof BrowserToolSpecs;

/** When `call` rejects, Claude gets the error as the tool's result. */
export async function buildBrowserMcp(call: (name: string, args: unknown) => Promise<ToolResult>): Promise<unknown> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { z } = await import('zod');
  const tools = Object.entries(browserToolSpecs(z)).map(([name, spec]) =>
    sdk.tool(name, spec.description, spec.shape, (args) => call(name, args)),
  );
  return sdk.createSdkMcpServer({ name: 'browser', version: '1.0.0', tools });
}
