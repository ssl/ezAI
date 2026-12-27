// The Hugging Face browser and the install that goes through ezAI into Ollama's store.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { hubName } from '../src/lib/hf-pull.ts';
import { quantOf, searchText } from '../src/lib/huggingface.ts';
import { type FakeHub, startFakeHub } from './fakes/fake-hub.ts';
import { connect, must, startTestDaemon, type TestClient, type TestDaemon } from './helpers.ts';

let hub: FakeHub;
let ollama: Server;
let td: TestDaemon;
let c: TestClient;
const store = new Map<string, number>();
const created: Array<Record<string, unknown>> = [];

before(async () => {
  hub = await startFakeHub();
  ollama = createServer((req, res) => {
    const digest = /^\/api\/blobs\/(sha256:[0-9a-f]{64})$/.exec(req.url ?? '')?.[1];
    const parts: Buffer[] = [];
    req.on('data', (d) => parts.push(d));
    req.on('error', () => {});
    req.on('end', () => {
      const body = Buffer.concat(parts);
      if (digest && req.method === 'HEAD') {
        res.statusCode = store.has(digest) ? 200 : 404;
        return void res.end();
      }
      if (digest) {
        if (`sha256:${createHash('sha256').update(body).digest('hex')}` !== digest) {
          res.statusCode = 400;
          return void res.end('{"error":"digest mismatch"}');
        }
        store.set(digest, body.length);
        res.statusCode = 201;
        return void res.end();
      }
      if (req.url === '/api/create') {
        created.push(JSON.parse(body.toString('utf8')));
        return void res.end('{"status":"parsing GGUF"}\n{"status":"success"}\n');
      }
      res.end('{"models":[]}');
    });
  });
  await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', r));
  td = await startTestDaemon(
    (cfg) => {
      cfg.ollamaUrl = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`;
    },
    { engines: { images: { hub: hub.url, families: hub.families, build: null } } },
  );
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
  await hub.close();
  ollama.closeAllConnections();
  await new Promise((r) => ollama.close(r));
});

const pull = async (name: string) => {
  const from = c.eventsOf('models.pull', (e) => e.done).length;
  await c.request('models.pull', { name });
  for (;;) {
    const done = c.eventsOf('models.pull', (e) => e.done)[from];
    if (done) return done;
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('names: a pasted address is the repository it names, and a quantization is read from a file name', () => {
  assert.equal(searchText(' https://huggingface.co/acme/chat-GGUF/tree/main '), 'acme/chat-GGUF');
  assert.equal(searchText('hf.co/acme/chat-GGUF:Q4_K_M'), 'acme/chat-GGUF');
  assert.equal(searchText('qwen coder'), 'qwen coder');
  assert.equal(quantOf('a/Qwen3-4B-UD-Q4_K_XL.gguf'), 'UD-Q4_K_XL');
  assert.equal(quantOf('model.gguf'), null);
  assert.deepEqual(hubName('hf.co/acme/chat-GGUF:Q8_0'), { repo: 'acme/chat-GGUF', tag: 'Q8_0' });
  assert.equal(hubName('qwen3:4b'), null);
  assert.equal(hubName('hf.co/../x'), null);
});

test('search: text models and variants of the image models, without what needs an account', async () => {
  hub.repos['acme/locked-GGUF'] = { files: {}, meta: { gated: 'auto', gguf: {}, downloads: 1 } };
  assert.deepEqual(await c.request('models.hfSearch', { kind: 'text', q: 'https://huggingface.co/acme/chat-GGUF' }), [
    { repo: 'acme/chat-GGUF', downloads: 5000, likes: 1, license: 'acme-license', params: 9e9, context: 131072, vision: true },
  ]);
  assert.equal((await c.request('models.hfSearch', { kind: 'text' })).length, 1);
  assert.deepEqual(await c.request('models.hfSearch', { kind: 'image', sort: 'downloads' }), [
    { repo: 'acme/paint-GGUF', downloads: 900, likes: 1, license: 'apache-2.0', family: 'Paint' },
  ]);
  assert.match(must(hub.asked.at(-1)), /sort=downloads/);
});

test('builds: what Ollama would really get, projector included; a helper file is no build', async () => {
  const r = await c.request('models.hfBuilds', { kind: 'text', repo: 'acme/chat-GGUF' });
  assert.deepEqual(
    r.builds.map((b) => [b.label, b.install, b.size, b.fit]),
    [
      ['Q4_K_M', 'hf.co/acme/chat-GGUF:Q4_K_M', 240 * 1024 + 31, 'runs'],
      ['Q8_0', 'hf.co/acme/chat-GGUF:Q8_0', 440 * 1024, 'runs'],
    ],
  );
  assert.equal(r.pick, 'hf.co/acme/chat-GGUF:Q4_K_M');
  const image = await c.request('models.hfBuilds', { kind: 'image', repo: 'acme/paint-GGUF' });
  assert.deepEqual(
    image.builds.map((b) => [b.install, b.size]),
    [
      ['paint-Q4_K_M.gguf', 416 * 1024],
      ['paint-Q8_0.gguf', 660 * 1024],
    ],
  );
  await assert.rejects(c.request('models.hfBuilds', { kind: 'text', repo: '../x' }), { code: 'bad_request' });
  await assert.rejects(c.request('models.hfBuilds', { kind: 'text', repo: 'acme/none' }), { code: 'not_found' });
});

test('a model that only comes in parts says so', async () => {
  hub.repos['acme/huge-GGUF'] = {
    files: { 'huge-Q4_K_M-00001-of-00002.gguf': Buffer.alloc(9), 'huge-Q4_K_M-00002-of-00002.gguf': Buffer.alloc(8) },
  };
  const r = await c.request('models.hfBuilds', { kind: 'text', repo: 'acme/huge-GGUF' });
  assert.deepEqual([r.builds, r.pick, r.split], [[], null, true]);
});

test("installing streams the files into Ollama's store, goes on after a broken connection and makes the model", async () => {
  hub.breakNext = 1;
  const done = await pull('hf.co/acme/chat-GGUF:Q4_K_M');
  assert.equal(done.error, undefined);
  assert.ok(
    hub.asked.some((a) => / from \d{4,}$/.test(a)),
    'the rest is asked for, not the whole file again',
  );
  assert.deepEqual([...store.values()], [200 * 1024, 40 * 1024]);
  const [m] = created;
  assert.equal(m?.model, 'hf.co/acme/chat-GGUF:Q4_K_M');
  assert.deepEqual(m?.files, { 'model-0.gguf': [...store.keys()][0], 'projector-1.gguf': [...store.keys()][1] });
  assert.equal(m?.template, '{{ .Prompt }}');
  assert.deepEqual(m?.parameters, { stop: ['<end>'] });
});

test('a file already in the store is not downloaded again; one that does not match makes no model', async () => {
  const before = hub.asked.length;
  await pull('hf.co/acme/chat-GGUF:Q4_K_M');
  assert.equal(hub.asked.slice(before).filter((a) => a.includes('/blobs/')).length, 2, 'only the template and the parameters');
  hub.corrupt = true;
  const bad = await pull('hf.co/acme/chat-GGUF:Q8_0');
  hub.corrupt = false;
  assert.match(must(bad.error), /digest mismatch/);
  assert.match(must((await pull('hf.co/acme/chat-GGUF:Q2_K')).error), /has no acme\/chat-GGUF:Q2_K/);
  assert.equal(created.length, 2);
});
