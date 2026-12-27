// A stand-in for huggingface.co on loopback, with small files: the model search, a repository's files, the registry Ollama reads,
// and the downloads behind a redirect. It also serves the image engine: a zip whose `sd-server` runs fake-sd-server.ts.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import type { EngineBuild } from '../../src/lib/image-engine.ts';
import type { ImageFamily, ImageFile, ImageSlot } from '../../src/lib/image-models.ts';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const REV = 'a'.repeat(40);

/** A zip as the engine's releases are: files at the top, deflated. */
export function zipOf(files: Record<string, Buffer | string>): Buffer {
  const parts: Buffer[] = [];
  const entries: Buffer[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const full = Buffer.from(content);
    const packed = deflateRawSync(full);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(full.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(at, 42);
    parts.push(local, Buffer.from(name), packed);
    entries.push(entry, Buffer.from(name));
    at += 30 + name.length + packed.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}

export interface FakeRepo {
  /** File name → its bytes. */
  files: Record<string, Buffer>;
  /** Merged into the answers of the API. */
  meta?: Record<string, unknown>;
  /** Tag → what Ollama gets for it; a tag not in it answers 400. */
  tags?: Record<string, { model: string; projector?: string; template?: string; params?: object }>;
}
export interface FakeHub {
  url: string;
  repos: Record<string, FakeRepo>;
  families: ImageFamily[];
  build: EngineBuild;
  /** Method, path and query of every request, with the range when there was one. */
  asked: string[];
  /** Waits this long between chunks of 64 KB. */
  chunkDelayMs: number;
  /** Ends this many downloads halfway. */
  breakNext: number;
  /** Serves other bytes of the same size. */
  corrupt: boolean;
  close(): Promise<void>;
}

const KB = 1024;
export const bytes = (size: number, seed: string): Buffer => Buffer.alloc(size, seed);

export async function startFakeHub(): Promise<FakeHub> {
  const parts: Record<ImageSlot, Buffer> = {
    diffusion_model: bytes(256 * KB, 'dm'),
    llm: bytes(128 * KB, 'llm'),
    vae: bytes(32 * KB, 'vae'),
  };
  const other = bytes(300 * KB, 'other');
  const file = (slot: ImageSlot, repo: string, name: string, b: Buffer): ImageFile => ({
    slot,
    repo,
    rev: REV,
    file: name,
    size: b.length,
    sha256: sha(b),
  });
  const shared = [file('llm', 'acme/parts', 'text/llm-Q4_K_M.gguf', parts.llm), file('vae', 'acme/parts', 'vae.safetensors', parts.vae)];
  const family = (id: string, name: string, edits: boolean, main: ImageFile): ImageFamily => ({
    ...{ id, name, edits, recipe: id, base: `acme/${name}` },
    ...{ license: 'apache-2.0', licenseUrl: `https://huggingface.co/acme/${name}`, files: [main, ...shared] },
  });
  const script = fileURLToPath(new URL('./fake-sd-server.ts', import.meta.url));
  const zip = zipOf({
    'sd-server': `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    'sd-cli': 'not wanted',
    'ggml.txt': 'MIT',
  });
  const hub: FakeHub = {
    url: '',
    repos: {
      'acme/parts': { files: { 'text/llm-Q4_K_M.gguf': parts.llm, 'vae.safetensors': parts.vae } },
      'acme/paint-GGUF': {
        files: {
          'paint-Q4_K_M.gguf': parts.diffusion_model,
          'paint-Q8_0.gguf': bytes(500 * KB, 'q8'),
          'mmproj-paint-F16.gguf': bytes(200 * KB, 'mm'),
        },
        meta: { pipeline_tag: 'text-to-image', downloads: 900, cardData: { license: 'apache-2.0', base_model: ['acme/Paint'] } },
      },
      'acme/draw-GGUF': { files: { 'draw-Q4_K_M.gguf': other } },
      'acme/chat-GGUF': {
        files: {
          'chat-Q4_K_M.gguf': bytes(200 * KB, 'q4'),
          'chat-Q8_0.gguf': bytes(400 * KB, 'q8'),
          'dflash-chat-Q2_K.gguf': bytes(8 * KB, 'draft'),
          'mmproj-chat-F16.gguf': bytes(40 * KB, 'mm'),
        },
        meta: {
          pipeline_tag: 'image-text-to-text',
          downloads: 5000,
          cardData: { license: 'other', license_name: 'acme-license' },
          gguf: { total: 9e9, context_length: 131072 },
        },
        tags: {
          Q4_K_M: { model: 'chat-Q4_K_M.gguf', projector: 'mmproj-chat-F16.gguf', template: '{{ .Prompt }}', params: { stop: ['<end>'] } },
          Q8_0: { model: 'chat-Q8_0.gguf', projector: 'mmproj-chat-F16.gguf' },
        },
      },
    },
    families: [
      family('paint', 'Paint', true, file('diffusion_model', 'acme/paint-GGUF', 'paint-Q4_K_M.gguf', parts.diffusion_model)),
      family('draw', 'Draw', false, file('diffusion_model', 'acme/draw-GGUF', 'draw-Q4_K_M.gguf', other)),
    ],
    build: { url: '', size: zip.length, sha256: sha(zip) },
    asked: [],
    chunkDelayMs: 0,
    breakNext: 0,
    corrupt: false,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
  const texts = new Map<string, Buffer>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://hub');
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1];
    hub.asked.push(`${req.method} ${req.url}${range ? ` from ${range}` : ''}`);
    const json = (o: unknown, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    const send = async (body: Buffer) => {
      const out = (hub.corrupt ? Buffer.alloc(body.length, 'x') : body).subarray(Number(range ?? 0));
      res.writeHead(range ? 206 : 200, { 'content-length': String(out.length) });
      const cut = hub.breakNext > 0 && out.length > 64 * KB ? out.length / 2 : Number.POSITIVE_INFINITY;
      for (let i = 0; i < out.length && !res.destroyed; i += 64 * KB) {
        if (i >= cut) {
          hub.breakNext--;
          return void res.destroy();
        }
        res.write(out.subarray(i, i + 64 * KB));
        await new Promise((r) => setTimeout(r, hub.chunkDelayMs));
      }
      res.end();
    };
    const path = decodeURIComponent(url.pathname);
    if (path === '/engine.zip') return send(zip);
    if (path === '/api/models') {
      const filter = url.searchParams.get('filter') ?? '';
      const q = (url.searchParams.get('search') ?? '').toLowerCase();
      const base = /base_model:quantized:(.+)$/.exec(filter)?.[1];
      const found = Object.entries(hub.repos).filter(([id, r]) => {
        const card = (r.meta?.cardData ?? {}) as { base_model?: string[] };
        return r.meta && id.toLowerCase().includes(q) && (base ? card.base_model?.includes(base) : r.meta.gguf !== undefined);
      });
      return json(found.map(([id, r]) => ({ id, likes: 1, gated: false, ...r.meta })));
    }
    const repo = (p: string) => /^([^/]+\/[^/]+)(?:\/(.*))?$/.exec(p);
    if (path.startsWith('/api/models/')) {
      const id = path.slice('/api/models/'.length);
      const r = hub.repos[id];
      if (!r) return json({ error: 'Repository not found' }, 404);
      const siblings = Object.entries(r.files).map(([rfilename, b]) => ({
        rfilename,
        size: b.length,
        lfs: { sha256: sha(b), size: b.length },
      }));
      return json({ id, sha: REV, gated: false, ...r.meta, siblings });
    }
    if (path.startsWith('/v2/')) {
      const [, id = '', rest = ''] = repo(path.slice(4)) ?? [];
      const r = hub.repos[id];
      const tag = r?.tags?.[rest.replace(/^manifests\//, '')];
      if (rest.startsWith('manifests/')) {
        if (!r || !tag) return json({ error: 'The specified tag is not available in the repository.' }, 400);
        const layer = (kind: string, b: Buffer) => {
          texts.set(sha(b), b);
          return { mediaType: `application/vnd.ollama.image.${kind}`, digest: `sha256:${sha(b)}`, size: b.length };
        };
        const { model, projector, template, params } = tag;
        return json({
          schemaVersion: 2,
          layers: [
            layer('model', r.files[model] ?? Buffer.alloc(1)),
            ...(projector ? [layer('projector', r.files[projector] ?? Buffer.alloc(1))] : []),
            ...(template ? [layer('template', Buffer.from(template))] : []),
            ...(params ? [layer('params', Buffer.from(JSON.stringify(params)))] : []),
          ],
        });
      }
      const blob = texts.get(rest.replace(/^blobs\/sha256:/, ''));
      return blob ? send(blob) : json({}, 404);
    }
    if (path.startsWith('/cdn/')) {
      const [, id = '', name = ''] = repo(path.slice(5)) ?? [];
      const b = hub.repos[id]?.files[name];
      return b ? send(b) : json({}, 404);
    }
    const [, id = '', rest = ''] = repo(path.slice(1)) ?? [];
    const name = rest.replace(/^resolve\/[0-9a-f]{40}\//, '');
    if (!hub.repos[id]?.files[name]) return json({}, 404);
    res.writeHead(302, { location: `/cdn/${id}/${name}` });
    return void res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  hub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  hub.build.url = `${hub.url}/engine.zip`;
  return hub;
}
