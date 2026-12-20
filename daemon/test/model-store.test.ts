import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { CatalogModel, StoreModel } from '../../protocol/index.ts';
import { MODEL_CATALOG } from '../src/lib/model-catalog-data.ts';
import {
  checkTag,
  fitOf,
  hardwareFrom,
  manifestSize,
  parseNvidiaSmi,
  parseSysctl,
  picksFor,
  readHardware,
  refreshCatalog,
} from '../src/lib/model-store.ts';
import { type FakeRegistry, fakeMac, manifestOf, startFakeRegistry } from './fakes/fake-registry.ts';

const GIB = 1024 ** 3;
const GB = 1e9;
const model = (name: string, size: number, o: Partial<CatalogModel> = {}): CatalogModel => ({
  name,
  family: name.split(':')[0] ?? name,
  size,
  capabilities: [],
  uses: ['chat'],
  ...o,
});

test('sysctl: names and values, an unknown name left out', () => {
  const out = parseSysctl("machdep.cpu.brand_string: Apple M4 Max\nsysctl: unknown oid 'iogpu.wired_limit_mb'\nhw.memsize: 137438953472\n");
  assert.deepEqual(out, { 'machdep.cpu.brand_string': 'Apple M4 Max', 'hw.memsize': '137438953472' });
});

test('nvidia-smi: one GPU per line in MiB; N/A, errors and other lines are left out', () => {
  assert.deepEqual(parseNvidiaSmi('NVIDIA GeForce RTX 4090, 24564 MiB\nNVIDIA RTX A6000, 49140 MiB\n'), [
    { name: 'NVIDIA GeForce RTX 4090', memory: 24564 * 1024 * 1024 },
    { name: 'NVIDIA RTX A6000', memory: 49140 * 1024 * 1024 },
  ]);
  assert.deepEqual(parseNvidiaSmi('NVIDIA GB10, [N/A]\n'), []);
  assert.deepEqual(parseNvidiaSmi('NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.\n'), []);
  assert.deepEqual(parseNvidiaSmi(''), []);
});

test('Apple Silicon: unified, about three quarters above 36 GB and two thirds below, or the wired limit that is set', () => {
  const mac = (gb: number, wired = '0') =>
    hardwareFrom({
      platform: 'darwin',
      arch: 'arm64',
      memory: 1,
      sysctl: { 'machdep.cpu.brand_string': 'Apple M4 Max', 'hw.memsize': String(gb * GIB), 'iogpu.wired_limit_mb': wired },
      gpus: [],
      diskFree: 100 * GB,
    });
  const big = mac(128);
  assert.equal(big.chip, 'Apple M4 Max');
  assert.equal(big.unified, true);
  assert.equal(big.memory, 128 * GIB);
  assert.equal(big.fast, 96 * GIB);
  assert.equal(big.max, Math.floor(128 * GIB * 0.9));
  assert.equal(big.diskFree, 100 * GB);
  assert.equal(mac(16).fast, Math.floor((16 * GIB * 2) / 3));
  assert.equal(mac(128, String(120 * 1024)).fast, 120 * GIB);
});

test('NVIDIA: the VRAM of all GPUs runs fast, half the memory beyond it slowly; no GPU: half the memory', () => {
  const gpus = parseNvidiaSmi('NVIDIA GeForce RTX 4090, 24564 MiB');
  const pc = hardwareFrom({ platform: 'linux', arch: 'x64', memory: 64 * GIB, cpu: 'AMD Ryzen 9', sysctl: {}, gpus, diskFree: null });
  assert.equal(pc.unified, false);
  assert.equal(pc.chip, 'AMD Ryzen 9');
  assert.equal(pc.fast, 24564 * 1024 * 1024);
  assert.equal(pc.max, 24564 * 1024 * 1024 + 32 * GIB);
  const cpu = hardwareFrom({ platform: 'linux', arch: 'x64', memory: 64 * GIB, sysctl: {}, gpus: [], diskFree: null });
  assert.equal(cpu.fast, 32 * GIB);
  assert.equal(cpu.max, Math.floor(64 * GIB * 0.9));
  // an Intel Mac has no unified memory for the GPU
  assert.equal(hardwareFrom({ platform: 'darwin', arch: 'x64', memory: 32 * GIB, sysctl: {}, gpus: [], diskFree: null }).unified, false);
});

test('readHardware asks sysctl on a Mac and nvidia-smi elsewhere; a missing program is no GPU', async () => {
  const calls: string[] = [];
  const mac = await readHardware({
    platform: 'darwin',
    arch: 'arm64',
    modelsDir: '/',
    run: async (cmd, args) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      return 'machdep.cpu.brand_string: Apple M4 Max\nhw.memsize: 137438953472\niogpu.wired_limit_mb: 0\n';
    },
  });
  assert.deepEqual(calls, ['sysctl machdep.cpu.brand_string hw.memsize iogpu.wired_limit_mb']);
  assert.equal(mac.fast, 96 * GIB);
  assert.equal(typeof mac.diskFree, 'number');
  calls.length = 0;
  const linux = await readHardware({
    platform: 'linux',
    arch: 'x64',
    modelsDir: '/no/such/folder/models',
    run: async (cmd, args) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      return null;
    },
  });
  assert.deepEqual(calls, ['nvidia-smi --query-gpu=name,memory.total --format=csv,noheader']);
  assert.deepEqual(linux.gpus, []);
  assert.equal(linux.fast, Math.floor(linux.memory / 2));
});

test('fit: the largest build plus a fifth for the context, against fast and max memory; disk before memory', () => {
  const hw = fakeMac(16, 50 * GB); // fast 10.67 GiB, max 14.4 GiB
  assert.equal(fitOf(model('a', 8 * GB), hw), 'runs');
  assert.equal(fitOf(model('a', 6 * GB, { sizeMax: 10 * GB }), hw), 'tight');
  assert.equal(fitOf(model('a', 12 * GB), hw), 'tight');
  assert.equal(fitOf(model('a', 14 * GB), hw), 'too_big');
  assert.equal(fitOf(model('a', 60 * GB), hw), 'no_space');
  assert.equal(fitOf(model('a', 8 * GB), { ...hw, diskFree: null }), 'runs');
  // the edge: exactly what fits fast still runs
  assert.equal(fitOf(model('a', hw.fast / 1.2), hw), 'runs');
  assert.equal(fitOf(model('a', hw.fast / 1.2 + 1e6), hw), 'tight');
});

test('picks: per use the biggest model that runs well', () => {
  const ms: StoreModel[] = [
    { ...model('small:1b', 1 * GB, { uses: ['small'] }), fit: 'runs' },
    { ...model('small:4b', 4 * GB, { uses: ['chat', 'small'] }), fit: 'runs' },
    { ...model('chat:30b', 20 * GB), fit: 'runs' },
    { ...model('chat:120b', 70 * GB), fit: 'tight' },
    { ...model('code:30b', 19 * GB, { uses: ['code'] }), fit: 'runs' },
    { ...model('code:big', 90 * GB, { uses: ['code'] }), fit: 'too_big' },
  ];
  assert.deepEqual(picksFor(ms), { chat: 'chat:30b', code: 'code:30b', small: 'small:4b' });
  assert.deepEqual(picksFor(ms.map((m) => ({ ...m, fit: 'too_big' }))), {});
});

test('manifest: the bytes of a Docker v2 manifest with a model layer; any other shape is refused', () => {
  assert.equal(manifestSize(JSON.parse(manifestOf(5000))), 5000);
  const ok = JSON.parse(manifestOf(5000));
  const tensors = { ...ok, layers: [{ mediaType: 'application/vnd.ollama.image.tensor', size: 7 }] };
  assert.equal(manifestSize(tensors), 7);
  for (const bad of [
    null,
    [],
    'x',
    { ...ok, schemaVersion: 1 },
    { ...ok, layers: [] },
    { ...ok, layers: 'x' },
    { ...ok, layers: [{ mediaType: 'application/vnd.ollama.image.params', size: 100 }] },
    { ...ok, layers: [{ mediaType: 'application/vnd.ollama.image.model', size: '5000' }] },
    { ...ok, layers: [{ mediaType: 'application/vnd.ollama.image.model', size: -1 }] },
    { ...ok, layers: [{ mediaType: 'application/vnd.ollama.image.model', size: 1.5 }] },
    { ...ok, layers: [{ mediaType: 'application/vnd.ollama.image.model', size: 0 }] },
    { errors: [{ code: 'UNAUTHORIZED' }] },
  ])
    assert.equal(manifestSize(bad), null, JSON.stringify(bad));
});

let reg: FakeRegistry;
before(async () => {
  reg = await startFakeRegistry();
});
after(() => reg.close());

test('registry: a size, gone for a 404, null for what it cannot tell; a redirect is not followed', async () => {
  reg.tags = {
    'a:1b': 1234,
    'b:latest': { body: '<html>not json</html>' },
    'c:1b': { body: JSON.stringify({ schemaVersion: 2, layers: [{ mediaType: 'x', size: 1 }] }) },
    'd:1b': { body: '', status: 302 },
    'e:1b': { body: '', status: 500 },
  };
  assert.equal(await checkTag(reg.url, 'a:1b'), 1234);
  assert.equal(await checkTag(reg.url, 'b'), null);
  assert.equal(await checkTag(reg.url, 'c:1b'), null);
  assert.equal(await checkTag(reg.url, 'd:1b'), null);
  assert.equal(await checkTag(reg.url, 'e:1b'), null);
  assert.equal(await checkTag(reg.url, 'gone:1b'), 'gone');
  assert.equal(await checkTag('http://127.0.0.1:9', 'a:1b'), null);
  assert.ok(reg.paths.includes('/v2/library/b/manifests/latest'));
  assert.ok(!reg.paths.includes('/elsewhere'));
});

test('refresh: sizes from the registry, a gone tag left out, the bundled entry kept when the answer is unknown', async () => {
  const list = [
    model('a:1b', 1000, { sizeMax: 1500 }),
    model('big:1b', 1000, { sizeMax: 1500 }),
    model('gone:1b', 1000),
    model('odd:1b', 1000),
  ];
  reg.tags = { 'a:1b': 1100, 'big:1b': 2000, 'odd:1b': { body: '{"schemaVersion":1}' } };
  const r = await refreshCatalog(reg.url, list);
  assert.equal(r.live, false);
  assert.deepEqual(
    r.models.map((m) => [m.name, m.size, m.sizeMax]),
    [
      ['a:1b', 1100, 1500],
      ['big:1b', 2000, undefined],
      ['odd:1b', 1000, undefined],
    ],
  );
  reg.tags = { 'a:1b': 1100, 'big:1b': 2000, 'odd:1b': 3000 };
  assert.equal((await refreshCatalog(reg.url, list)).live, true);
});

test('the bundled catalog is well formed: unique names, exact sizes, known uses and capabilities', () => {
  const names = new Set<string>();
  for (const m of MODEL_CATALOG) {
    assert.ok(!names.has(m.name), m.name);
    names.add(m.name);
    assert.match(m.name, /^[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)?$/);
    assert.ok(Number.isSafeInteger(m.size) && m.size > 1e8, m.name);
    if (m.sizeMax !== undefined) assert.ok(m.sizeMax > m.size, m.name);
    for (const u of m.uses) assert.ok(['chat', 'code', 'reasoning', 'small'].includes(u), m.name);
    for (const c of m.capabilities) assert.ok(['tools', 'vision', 'thinking', 'embedding'].includes(c), m.name);
  }
  for (const use of ['chat', 'code', 'small'] as const)
    assert.ok(
      MODEL_CATALOG.some((m) => m.uses.includes(use)),
      use,
    );
});
