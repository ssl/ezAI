// A stand-in for the whisper.cpp model repository on Hugging Face, on loopback: `/ggml-<name>.bin` redirects to the file, as
// Hugging Face does to its CDN. `url` and `models` go into `startDaemon({ engines: { whisper } })`.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { VoiceModelName } from '../../../protocol/index.ts';
import type { WhisperModelFile } from '../../src/lib/whisper.ts';

export interface FakeWhisperModels {
  url: string;
  models: WhisperModelFile[];
  /** Serves other bytes than the hash says, of the same size. */
  corrupt: boolean;
  /** Waits this long between chunks of 1 KB, so a download can be watched or stopped. */
  chunkDelayMs: number;
  paths: string[];
  close(): Promise<void>;
}

export async function startFakeWhisperModels(
  sizes: Partial<Record<VoiceModelName, number>> = { base: 64 * 1024 },
): Promise<FakeWhisperModels> {
  const bodies = new Map<string, Buffer>();
  const models: WhisperModelFile[] = [];
  for (const [name, size] of Object.entries(sizes) as [VoiceModelName, number][]) {
    const body = Buffer.alloc(size, name);
    bodies.set(`ggml-${name}.bin`, body);
    models.push({ name, size, sha256: createHash('sha256').update(body).digest('hex') });
  }
  const fake: FakeWhisperModels = {
    url: '',
    models,
    corrupt: false,
    chunkDelayMs: 0,
    paths: [],
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
  const server = createServer(async (req, res) => {
    const path = req.url ?? '/';
    fake.paths.push(path);
    const file = /^\/(?:files\/)?(ggml-[a-z0-9-]+\.bin)$/.exec(path)?.[1];
    const body = file ? bodies.get(file) : undefined;
    if (!body) {
      res.writeHead(404);
      return void res.end('Entry not found');
    }
    if (!path.startsWith('/files/')) {
      res.writeHead(302, { location: `/files/${file}` });
      return void res.end();
    }
    const out = fake.corrupt ? Buffer.alloc(body.length, 'x') : body;
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(out.length) });
    for (let i = 0; i < out.length && !res.destroyed; i += 1024) {
      res.write(out.subarray(i, i + 1024));
      if (fake.chunkDelayMs) await new Promise((r) => setTimeout(r, fake.chunkDelayMs));
    }
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
