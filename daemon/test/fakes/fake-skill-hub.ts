// A stand-in for skills.sh and GitHub on loopback: /api/search, the commits and trees endpoints of the API, and raw files
// under /raw. `urls` goes into `startDaemon({ engines: { skillHub } })`.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SkillHubUrls } from '../../src/lib/skill-hub.ts';

/**
 * A file's text, or a symbolic link to `link`; `size` overrides what the tree says. `status` answers the raw file with that
 * error, `hang` starts the answer and never ends it.
 */
export type FakeFile = string | { link: string } | { body: string; size: number } | { status: number } | { hang: true };
export interface FakeSkillHub {
  urls: SkillHubUrls;
  /** `source` → path → file. */
  repos: Record<string, Record<string, FakeFile>>;
  /** What /api/search answers: a body (JSON-encoded) or a function of q. */
  search: unknown;
  searchStatus: number;
  /** When set, every request is answered with a 302 to this path of the stand-in. */
  redirect: string | null;
  paths: string[];
  /** Paths of `hang` files whose request the client closed. */
  dropped: string[];
  close(): Promise<void>;
}

export const FAKE_REV = 'f'.repeat(40);

export async function startFakeSkillHub(): Promise<FakeSkillHub> {
  const hub: Omit<FakeSkillHub, 'urls' | 'close'> = {
    repos: {},
    search: { query: '', skills: [] },
    searchStatus: 200,
    redirect: null,
    paths: [],
    dropped: [],
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    hub.paths.push(url.pathname);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (hub.redirect && url.pathname !== hub.redirect) {
      res.writeHead(302, { location: hub.redirect });
      return res.end();
    }
    if (url.pathname === '/api/search') {
      const q = url.searchParams.get('q') ?? '';
      const body = typeof hub.search === 'function' ? (hub.search as (q: string) => unknown)(q) : hub.search;
      if (typeof body === 'string') {
        res.writeHead(hub.searchStatus);
        return res.end(body);
      }
      return json(hub.searchStatus, body);
    }
    let m = /^\/repos\/([^/]+\/[^/]+)\/commits\/(.+)$/.exec(url.pathname);
    if (m) return m[1] && hub.repos[m[1]] ? json(200, { sha: FAKE_REV }) : json(404, { message: 'Not Found' });
    m = /^\/repos\/([^/]+\/[^/]+)\/git\/trees\/([0-9a-f]{40})$/.exec(url.pathname);
    if (m) {
      const repo = m[1] ? hub.repos[m[1]] : undefined;
      if (!repo) return json(404, { message: 'Not Found' });
      const tree = Object.entries(repo).map(([path, f]) =>
        typeof f === 'string'
          ? { path, mode: '100644', type: 'blob', size: Buffer.byteLength(f) }
          : 'link' in f
            ? { path, mode: '120000', type: 'blob', size: f.link.length }
            : { path, mode: '100644', type: 'blob', size: 'size' in f ? f.size : 1 },
      );
      return json(200, { sha: FAKE_REV, tree, truncated: false });
    }
    m = /^\/raw\/([^/]+\/[^/]+)\/([0-9a-f]{40})\/(.+)$/.exec(url.pathname);
    if (m) {
      const path = (m[3] ?? '').split('/').map(decodeURIComponent).join('/');
      const f = m[1] ? hub.repos[m[1]]?.[path] : undefined;
      if (f === undefined) return json(404, {});
      if (typeof f !== 'string' && 'status' in f) return json(f.status, {});
      res.writeHead(200, { 'content-type': 'text/plain' });
      if (typeof f !== 'string' && 'hang' in f) {
        res.on('close', () => hub.dropped.push(path));
        return res.write('x');
      }
      return res.end(typeof f === 'string' ? f : 'link' in f ? f.link : f.body);
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(hub, {
    urls: { skillsSh: base, githubApi: base, githubRaw: `${base}/raw` },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  });
}

/** A SKILL.md with this name and description. */
export const skillMd = (name: string, description = `About ${name}`, body = 'Do it.') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
