// A stand-in for registry.ollama.ai on loopback: /v2/library/<name>/manifests/<tag>. `url` goes into
// `startDaemon({ engines: { modelRegistry } })`.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ModelHardware } from '../../../protocol/index.ts';

export interface FakeRegistry {
  url: string;
  /** `name:tag` → the bytes of its model layer, or a body to answer as it is. A tag not in it is a 404. */
  tags: Record<string, number | { body: string; status?: number }>;
  paths: string[];
  close(): Promise<void>;
}

export const manifestOf = (size: number) =>
  JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: { mediaType: 'application/vnd.docker.container.image.v1+json', digest: `sha256:${'c'.repeat(64)}`, size: 100 },
    layers: [
      { mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${'a'.repeat(64)}`, size: size - 100 },
      { mediaType: 'application/vnd.ollama.image.params', digest: `sha256:${'b'.repeat(64)}`, size: 100 },
    ],
  });

export async function startFakeRegistry(tags: FakeRegistry['tags'] = {}): Promise<FakeRegistry> {
  const reg: FakeRegistry = {
    url: '',
    tags,
    paths: [],
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
  const server = createServer((req, res) => {
    const path = req.url ?? '/';
    reg.paths.push(path);
    const m = /^\/v2\/library\/([^/]+)\/manifests\/([^/]+)$/.exec(path);
    const t = m ? reg.tags[`${decodeURIComponent(m[1] ?? '')}:${decodeURIComponent(m[2] ?? '')}`] : undefined;
    if (t === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"errors":[{"code":"MANIFEST_UNKNOWN"}]}');
      return;
    }
    if (typeof t === 'number') {
      res.writeHead(200, { 'content-type': 'application/vnd.docker.distribution.manifest.v2+json' });
      res.end(manifestOf(t));
      return;
    }
    res.writeHead(t.status ?? 200, t.status && t.status >= 300 && t.status < 400 ? { location: '/elsewhere' } : {});
    res.end(t.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  reg.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return reg;
}

const GIB = 1024 ** 3;
/** A made-up computer: an Apple Silicon Mac with `gb` GB, plenty of disk. */
export const fakeMac = (gb: number, diskFree: number | null = 500 * GIB): ModelHardware => ({
  platform: 'darwin',
  arch: 'arm64',
  chip: 'Apple M9',
  memory: gb * GIB,
  unified: true,
  gpus: [],
  fast: Math.floor(gb * GIB * (gb > 36 ? 0.75 : 2 / 3)),
  max: Math.floor(gb * GIB * 0.9),
  diskFree,
});
