// Sits between Playwright and the desktop app's CDP endpoint so that one view that cannot answer does not stall the whole connection.
//
// connectOverCDP waits until every page it was attached to answers Page.enable. A view whose page is held in an alert or
// confirm (the app shows those in its panel until the user answers) or that waits on a cross-site navigation does not
// answer until then, so the connection timed out. The relay keeps such a page from Playwright until it answers a probe;
// then Playwright meets it as a page that just appeared.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

/** How long Playwright's setAutoAttach reply waits for the pages that were there to answer, so those are known when the connection is up. */
export const PROBE_WAIT_MS = 1_000;
const MAX_PAYLOAD = 256 * 1024 * 1024; // as Playwright's own transport
/** Ids of the relay's own commands; Playwright counts up from 1 on each connection. */
const PROBE_BASE = 2_000_000_000;

export interface CdpRelay {
  /** The browser endpoint for connectOverCDP; it takes one connection. */
  url: string;
  close(): void;
}

type Msg = { id?: number; method?: string; sessionId?: string; params?: Record<string, unknown> };

const parse = (text: string): Msg | null => {
  try {
    const m: unknown = JSON.parse(text);
    return m && typeof m === 'object' ? (m as Msg) : null;
  } catch {
    return null;
  }
};

/** Connects to the browser endpoint `upstream` (ws://…/devtools/browser/…) and listens on 127.0.0.1 for Playwright. */
export async function startCdpRelay(upstream: string, { probeWaitMs = PROBE_WAIT_MS, openMs = 10_000 } = {}): Promise<CdpRelay> {
  const up = new WebSocket(upstream, { perMessageDeflate: false, maxPayload: MAX_PAYLOAD, handshakeTimeout: openMs });
  await new Promise<void>((resolve, reject) => {
    up.once('open', () => resolve());
    up.once('error', reject);
  });
  const path = `/devtools/browser/${randomBytes(16).toString('hex')}`;
  const http = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  // no Origin: a web page may open a WebSocket to 127.0.0.1 too, and must not reach the app's pages through here
  const wss = new WebSocketServer({
    server: http,
    path,
    maxPayload: MAX_PAYLOAD,
    perMessageDeflate: false,
    verifyClient: ({ req }: { req: IncomingMessage }) => !req.headers.origin,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(0, '127.0.0.1', () => resolve());
    });
  } catch (e) {
    up.close();
    wss.close();
    throw e;
  }
  const addr = http.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;

  let down: WebSocket | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    up.close();
    down?.close();
    wss.close();
    http.close();
  };
  up.on('close', close);
  up.on('error', close);

  /** Pages kept from Playwright until they answer, by session id: the attach event and what came for them since. */
  const held = new Map<string, string[]>();
  const probes = new Map<number, string>();
  let probeSeq = PROBE_BASE;
  /** Ids of Playwright's root setAutoAttach calls. */
  const autoAttach = new Set<number>();
  /** The setAutoAttach reply and everything after it, while pages that were there have not answered yet. */
  let deferred: string[] | null = null;
  let deferTimer: NodeJS.Timeout | undefined;

  const send = (text: string) => {
    if (down?.readyState === WebSocket.OPEN) down.send(text);
  };
  const flush = () => {
    clearTimeout(deferTimer);
    const q = deferred;
    deferred = null;
    for (const text of q ?? []) send(text);
  };
  const release = (sid: string) => {
    const q = held.get(sid);
    held.delete(sid);
    for (const text of q ?? []) send(text);
    if (deferred && !held.size) flush();
  };

  const fromBrowser = (text: string) => {
    // big messages are screenshots and page content: only look inside what can matter
    const look =
      text.length < 4096 ||
      text.includes('"Target.attachedToTarget"') ||
      text.includes('"Target.detachedFromTarget"') ||
      [...held.keys()].some((sid) => text.includes(sid));
    const m = look ? parse(text) : null;
    if (m) {
      if (m.id !== undefined && probes.has(m.id)) {
        const sid = probes.get(m.id) ?? '';
        probes.delete(m.id);
        return release(sid);
      }
      const p = m.params ?? {};
      if (!m.sessionId && m.method === 'Target.attachedToTarget') {
        const info = (p.targetInfo ?? {}) as { type?: string };
        // a new page waits for Playwright before it runs anything, so only pages that were already there are probed
        if (info.type === 'page' && !p.waitingForDebugger && typeof p.sessionId === 'string') {
          const sid = p.sessionId;
          held.set(sid, [text]);
          const id = ++probeSeq;
          probes.set(id, sid);
          up.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: '0', returnByValue: true }, sessionId: sid }));
          return;
        }
      }
      if (!m.sessionId && m.method === 'Target.detachedFromTarget' && typeof p.sessionId === 'string' && held.has(p.sessionId)) {
        held.delete(p.sessionId);
        for (const [id, sid] of probes) if (sid === p.sessionId) probes.delete(id);
        if (deferred && !held.size) flush();
        return;
      }
      if (m.sessionId && held.has(m.sessionId)) {
        held.get(m.sessionId)?.push(text);
        return;
      }
      if (!m.sessionId && m.id !== undefined && autoAttach.delete(m.id) && held.size && !deferred) {
        deferred = [text];
        deferTimer = setTimeout(flush, probeWaitMs);
        return;
      }
    }
    if (deferred) deferred.push(text);
    else send(text);
  };

  wss.on('connection', (ws) => {
    if (down || closed) return ws.close();
    down = ws;
    http.close(); // one client: nothing else connects after Playwright
    ws.on('message', (data, isBinary) => {
      const text = isBinary ? data : String(data);
      if (typeof text === 'string' && text.length < 4096 && text.includes('"Target.setAutoAttach"')) {
        const m = parse(text);
        if (m && !m.sessionId && typeof m.id === 'number') autoAttach.add(m.id);
      }
      if (up.readyState === WebSocket.OPEN) up.send(text);
    });
    ws.on('close', close);
    ws.on('error', close);
  });
  up.on('message', (data, isBinary) => {
    if (isBinary) return void (down?.readyState === WebSocket.OPEN && down.send(data));
    fromBrowser(String(data));
  });

  return { url: `ws://127.0.0.1:${port}${path}`, close };
}
