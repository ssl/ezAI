import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import { MODEL_CATALOG } from '../src/lib/model-catalog-data.ts';
import { setupSteps } from '../src/modules/models.ts';
import { fakeMac, startFakeRegistry } from './fakes/fake-registry.ts';
import { connect, must, type RequestError, startTestDaemon, type TestClient, type TestDaemon, tempDir } from './helpers.ts';

let stub: Server;
let td: TestDaemon;
let c: TestClient;
let loaded = ['a:1b'];
let tags = [
  { name: 'a:1b', size: 1000, details: { family: 'a', parameter_size: '1B', quantization_level: 'Q4' } },
  { name: 'b:2b', size: 2000, details: {} },
];
const calls: string[] = [];
const ctx = (n: number) => ({ 'general.architecture': 'x', 'x.context_length': n });
const shows: Record<string, object> = {
  'a:1b': { capabilities: ['completion'], model_info: ctx(131072) },
  'b:2b': { capabilities: ['completion', 'tools', 'vision'], model_info: ctx(8192) },
  'c:3b': { capabilities: ['completion', 'tools'], model_info: ctx(65536) },
};

before(async () => {
  stub = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      calls.push(`${req.method} ${req.url} ${body}`);
      const json = (o: object) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(o));
      };
      if (req.url === '/api/tags') return json({ models: tags });
      if (req.url === '/api/show') {
        const facts = shows[JSON.parse(body).model];
        if (!facts) {
          res.statusCode = 404;
          return json({ error: 'model not found' });
        }
        return json(facts);
      }
      if (req.url === '/api/ps') return json({ models: loaded.map((name) => ({ name, size: 5 })) });
      if (req.url === '/api/pull') {
        const m = JSON.parse(body).model;
        if (m === 'bad:model') {
          res.end(`${JSON.stringify({ error: 'pull model manifest: file does not exist' })}\n`);
          return;
        }
        res.write(`${JSON.stringify({ status: 'pulling manifest' })}\n`);
        setTimeout(() => {
          res.write(`${JSON.stringify({ status: 'pulling abc', completed: 50, total: 100 })}\n`);
          setTimeout(() => {
            res.write(`${JSON.stringify({ status: 'pulling abc', completed: 100, total: 100 })}\n`);
            res.end(`${JSON.stringify({ status: 'success' })}\n`);
          }, 300);
        }, 300);
        return;
      }
      if (req.url === '/api/delete') {
        tags = tags.filter((t) => t.name !== JSON.parse(body).model);
        return json({});
      }
      if (req.url === '/api/generate') {
        loaded = [];
        return json({ done: true });
      }
      res.statusCode = 404;
      res.end('nope');
    });
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  td = await startTestDaemon((cfg) => {
    cfg.ollamaUrl = url;
  });
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
  stub.closeAllConnections();
  stub.close();
});

test('list marks the loaded models and ps lists them', async () => {
  const l = await c.request('models.list');
  assert.deepEqual(
    l.map((m) => [m.name, m.loaded]),
    [
      ['a:1b', true],
      ['b:2b', false],
    ],
  );
  assert.equal(l[0]?.parameterSize, '1B');
  assert.deepEqual(
    (await c.request('models.ps')).map((m) => m.name),
    ['a:1b'],
  );
});

test('profiles.models: tools and context from show decide code, asked once per model version', async () => {
  const saved = tags;
  tags = [...saved, { name: 'c:3b', size: 3000, details: {} }, { name: 'gone:1b', size: 1, details: {} }];
  try {
    const before = calls.filter((x) => x.startsWith('POST /api/show')).length;
    const list = await c.request('profiles.models', { id: 'local' });
    assert.deepEqual(
      list.map((m) => [m.id, m.tools, m.contextWindow, m.kinds?.code.ok, m.kinds?.code.reason, m.kinds?.chat.images]),
      [
        ['a:1b', false, 131072, false, 'no_tools', false],
        ['b:2b', true, 8192, false, 'context_small', true],
        ['c:3b', true, 65536, true, undefined, false],
        ['gone:1b', undefined, undefined, true, undefined, true],
      ],
    );
    await c.request('profiles.models', { id: 'local' });
    // the three that answered are cached, the one that failed is asked again
    assert.equal(calls.filter((x) => x.startsWith('POST /api/show')).length - before, 5);
    const profiles = td.app.service('profiles');
    assert.equal(profiles.defaultModel('local', 'code'), 'c:3b');
    assert.equal(profiles.defaultModel('local', 'chat'), 'qwen3-coder-next');
    assert.deepEqual(await profiles.availability('local', 'code', 'a:1b'), { ok: false, reason: 'no_tools', images: false });
    // not listed yet: show is asked for it
    shows['d:4b'] = { capabilities: ['completion'], model_info: ctx(4096) };
    assert.deepEqual(await profiles.availability('local', 'code', 'd:4b'), { ok: false, reason: 'no_tools', images: false });
    assert.deepEqual(await profiles.availability('local', 'code', 'unknown:1b'), { ok: true, images: true });
  } finally {
    tags = saved;
  }
});

test('models.claude lists the Claude models', async () => {
  const m = await c.request('models.claude');
  assert.ok(m.some((x) => x.id === 'sonnet'));
});

test('pull streams progress events and rejects concurrent pull of same name', async () => {
  const r = await c.request('models.pull', { name: 'c:3b' });
  assert.deepEqual(r, {});
  await assert.rejects(c.request('models.pull', { name: 'c:3b' }), (e: RequestError) => e.code === 'conflict');
  const prog = await c.waitEvent('models.pull', (e) => e.name === 'c:3b' && e.completed === 50);
  assert.equal(prog.total, 100);
  assert.equal(prog.done, false);
  const fin = await c.waitEvent('models.pull', (e) => e.name === 'c:3b' && e.done === true);
  assert.equal(fin.error, undefined);
  // after finishing, pulling again is allowed
  await c.request('models.pull', { name: 'c:3b' });
  await c.waitEvent('models.pull', (e) => e.name === 'c:3b' && e.done === true);
});

test('pull error is reported via event', async () => {
  await c.request('models.pull', { name: 'bad:model' });
  const e = await c.waitEvent('models.pull', (x) => x.name === 'bad:model' && x.done === true);
  assert.match(must(e.error, 'pull error'), /does not exist/);
});

test('a model can be unloaded and deleted', async () => {
  await c.request('models.unload', { name: 'a:1b' });
  assert.deepEqual(await c.request('models.ps'), []);
  await c.request('models.delete', { name: 'b:2b' });
  assert.deepEqual(
    (await c.request('models.list')).map((m) => m.name),
    ['a:1b'],
  );
  assert.ok(calls.some((x) => x.startsWith('DELETE /api/delete')));
});

test('models.hardware and models.catalog: the sizes the registry gives, the fit on this computer, picks per use', async () => {
  const sizes = Object.fromEntries(MODEL_CATALOG.map((m) => [m.name.includes(':') ? m.name : `${m.name}:latest`, m.size]));
  delete sizes['gemma4:31b'];
  sizes['gemma4:e2b'] = 30e9;
  const reg = await startFakeRegistry(sizes);
  const d = await startTestDaemon(undefined, { engines: { modelRegistry: reg.url, hardware: async () => fakeMac(24) } });
  const c2 = await connect(d);
  try {
    assert.deepEqual(await c2.request('models.hardware'), fakeMac(24));
    const cat = await c2.request('models.catalog');
    assert.equal(cat.source, 'live');
    assert.equal(cat.local, true);
    assert.deepEqual(cat.hardware, fakeMac(24));
    const fit = Object.fromEntries(cat.models.map((m) => [m.name, m.fit]));
    assert.equal(fit['gemma4:31b'], undefined);
    assert.equal(fit['gemma4:e4b'], 'runs');
    assert.equal(fit['qwen3.8:27b'], 'tight');
    assert.equal(fit['gpt-oss:120b'], 'too_big');
    // the registry's size, not the bundled one
    assert.equal(cat.models.find((m) => m.name === 'gemma4:e2b')?.size, 30e9);
    assert.equal(fit['gemma4:e2b'], 'too_big');
    assert.deepEqual(cat.picks, { chat: 'gpt-oss:20b', code: 'mimo-v2.6:9b', small: 'gemma4:e4b' });
    // asked once a day
    const asked = reg.paths.length;
    await c2.request('models.catalog');
    assert.equal(reg.paths.length, asked);
  } finally {
    c2.close();
    await d.stop();
    await reg.close();
    process.env.EZAI_HOME = td.home;
  }
});

test('models.catalog: the bundled list when the registry is not reached; no fit for an Ollama on another computer', async () => {
  const d = await startTestDaemon((cfg) => {
    cfg.ollamaUrl = 'http://192.0.2.1:11434';
  });
  const c2 = await connect(d);
  try {
    const cat = await c2.request('models.catalog');
    assert.equal(cat.source, 'bundled');
    assert.equal(cat.local, false);
    assert.equal(cat.models.length, MODEL_CATALOG.length);
    assert.ok(cat.models.every((m) => m.fit === 'unknown'));
    assert.deepEqual(cat.picks, {});
  } finally {
    c2.close();
    await d.stop();
    process.env.EZAI_HOME = td.home;
  }
});

test('model ops answer unavailable when Ollama is down', async () => {
  const d = await startTestDaemon((cfg) => {
    cfg.ollamaUrl = 'http://127.0.0.1:1';
  });
  const c2 = await connect(d);
  await assert.rejects(c2.request('models.list'), (e: RequestError) => e.code === 'unavailable');
  c2.close();
  await d.stop();
  process.env.EZAI_HOME = td.home;
});

test('ollama status reports whether it answers', async () => {
  const st = await c.request('models.ollamaStatus');
  assert.equal(st.running, true);
  assert.equal(typeof st.installed, 'boolean');
  assert.equal(typeof st.brew, 'boolean');
});

test('models.ollamaSetup starts Ollama with the programs it finds and tells every step, the output and the end to the clients', async (t) => {
  // stand-ins first on the PATH, so nothing on this machine is started or installed
  const bin = tempDir('bin');
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  script('ollama', 'exit 0');
  script(
    'brew',
    // holds the start until the test has seen the setup running
    `[ "$1" = list ] && exit 0\n[ -e "${join(bin, 'broken')}" ] && { echo "no such service" >&2; exit 1; }\nwhile [ ! -e "${join(bin, 'go')}" ]; do sleep 0.02; done\necho "started for $NONINTERACTIVE"`,
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  t.after(() => {
    process.env.PATH = path;
  });

  const [first, second] = await Promise.all([c.raw('models.ollamaSetup'), c.raw('models.ollamaSetup')]);
  assert.equal(first.ok, true);
  assert.equal(second.error?.code, 'conflict');
  assert.equal((await c.request('models.ollamaStatus')).setting, true);
  writeFileSync(join(bin, 'go'), '');
  const lines: string[] = [];
  for (;;) {
    const e = await c.waitEvent('models.setup');
    if (e.done) {
      assert.deepEqual(e, { ev: 'models.setup', line: '', done: true });
      break;
    }
    lines.push(e.line);
  }
  assert.deepEqual(lines, ['$ brew services start ollama', 'started for 1']);
  assert.equal((await c.request('models.ollamaStatus')).setting, false);

  writeFileSync(join(bin, 'broken'), '');
  await c.request('models.ollamaSetup');
  const failed = await c.waitEvent('models.setup', (e) => e.done);
  assert.equal(failed.error, 'brew stopped with code 1');
  assert.ok(c.eventsOf('models.setup').some((e) => e.line === 'no such service'));
  assert.equal((await c.request('models.ollamaStatus')).setting, false);
});

test('ollama: starting is the normal case, installing only when it is missing', () => {
  const args = (o: Parameters<typeof setupSteps>[0]) => setupSteps(o).map((s) => `${s.cmd.split('/').pop()} ${s.args.join(' ')}`);
  assert.deepEqual(args({ brew: '/b/brew', ollama: '/b/ollama', via: 'brew-service' }), ['brew services start ollama']);
  assert.deepEqual(args({ brew: null, ollama: '/b/ollama', via: 'mac-app' }), ['open -a Ollama']);
  assert.deepEqual(args({ brew: null, ollama: '/b/ollama', via: 'serve' }), ['ollama serve']);
  assert.deepEqual(args({ brew: '/b/brew', ollama: null, via: 'serve' }), ['brew install ollama', 'brew services start ollama']);
  assert.deepEqual(args({ brew: null, ollama: null, via: 'serve' }), []);
});
