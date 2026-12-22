import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { BUNDLED_CATALOG, type CatalogRow, mergeModels, parseCatalog } from '../src/lib/claude-models.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

const doc = (models: unknown[]) => ({
  schema_version: 1,
  surfaces: { cc: { model_selector_config: [{ id: 'cc', models }] }, chat: { model_selector_config: [{ id: 'chat', models: [] }] } },
});
const PUBLISHED = doc([
  { id: 'claude-opus-9-1', name: 'Opus 9.1', section: 'main', description: 'Newest' },
  { id: 'claude-sonnet-9', name: 'Sonnet 9', section: 'main', min_claude_code_version: '9.0.0' },
  { id: 'claude-fable-5-2', name: 'Fable 5.2', section: 'main' },
  { id: 'claude-opus-4-8', name: 'Opus 4.8', section: 'overflow' },
  { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', section: 'deprecated', disabled: true },
  { id: 'claude-mystery', name: 'Mystery', section: 'elsewhere' },
  { id: 'not a model', name: 'Bad', section: 'main' },
]);

test('parseCatalog keeps the Claude Code rows the picker can offer', () => {
  const rows = parseCatalog(PUBLISHED);
  assert.deepEqual(
    rows?.map((r) => [r.id, r.section]),
    [
      ['claude-opus-9-1', 'main'],
      ['claude-sonnet-9', 'main'],
      ['claude-fable-5-2', 'main'],
      ['claude-opus-4-8', 'more'],
    ],
  );
  assert.equal(rows?.[0]?.description, 'Newest');
  assert.equal(rows?.[1]?.minVersion, '9.0.0');
  assert.equal(parseCatalog({ surfaces: {} }), null);
  assert.equal(parseCatalog(doc([])), null);
  assert.equal(parseCatalog('nope'), null);
});

test("mergeModels: Claude Code's recommended model, then the catalog, grouped; aliases folded into the model they run; extras kept", () => {
  const catalog = parseCatalog(PUBLISHED) as CatalogRow[];
  const live = [
    { value: 'default', displayName: 'Default (recommended)', description: 'Sonnet 5.5 · Efficient', resolvedModel: 'claude-sonnet-5-5' },
    { value: 'fable', displayName: 'Fable', description: 'Fable 5.2 · For your toughest challenges', resolvedModel: 'claude-fable-5-2' },
    { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5.5 · Efficient', resolvedModel: 'claude-sonnet-5-5' },
    { value: 'claude-mythos-5-2', displayName: 'Mythos 5.2', description: 'Early access' },
    { value: 'opus', displayName: 'Opus', description: 'Opus (older)' },
    { value: 'haiku', displayName: 'Haiku', description: 'Haiku' },
  ];
  const m = mergeModels(live, catalog, '2.1.353');
  assert.deepEqual(
    m.map((x) => [x.id, x.label, x.section]),
    [
      ['claude-sonnet-5-5', 'Sonnet 5.5', 'main'],
      ['claude-opus-9-1', 'Opus 9.1', 'main'],
      ['claude-fable-5-2', 'Fable 5.2', 'main'],
      ['claude-mythos-5-2', 'Mythos 5.2', 'main'],
      ['haiku', 'Haiku', 'main'],
      ['claude-opus-4-8', 'Opus 4.8', 'more'],
    ],
  );
  assert.equal(m.find((x) => x.id === 'claude-fable-5-2')?.description, 'For your toughest challenges');
  assert.equal(m.find((x) => x.id === 'claude-sonnet-5-5')?.description, 'Efficient');
  assert.ok(!m.some((x) => x.id === 'default' || x.id === 'opus' || x.id === 'fable'));
  // a Claude Code new enough for every row gets them all; an unknown version is not held against a row
  assert.ok(mergeModels([], catalog, '9.0.0').some((x) => x.id === 'claude-sonnet-9'));
  assert.ok(mergeModels([], catalog, null).some((x) => x.id === 'claude-sonnet-9'));
});

test('the bundled catalog is a valid fallback with the main models in front', () => {
  const m = mergeModels([], BUNDLED_CATALOG);
  const firstMore = m.findIndex((x) => x.section === 'more');
  assert.ok(firstMore > 0 && m.slice(firstMore).every((x) => x.section === 'more'));
  assert.equal(new Set(m.map((x) => x.id)).size, m.length);
  assert.ok(m.every((x) => /^claude-[a-z]+-[\d-]+$/.test(x.id) && x.label));
});

let catalogServer: Server;
let served: unknown = PUBLISHED;
let hits = 0;
let td: TestDaemon;
let c: TestClient;
before(async () => {
  catalogServer = createServer((_req, res) => {
    hits++;
    if (served === null) {
      res.writeHead(503).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(served));
  });
  await new Promise<void>((r) => catalogServer.listen(0, '127.0.0.1', r));
  td = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/catalog-a' });
    },
    { engines: { claudeCatalog: `http://127.0.0.1:${(catalogServer.address() as AddressInfo).port}/catalog.json` } },
  );
  await td.app.secrets.set('keychain:ezai/catalog-a', 'dummy');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
  catalogServer.close();
});

test('profiles.models takes the published catalog, keeps it, and falls back to the bundled one', async () => {
  const first = await c.request('profiles.models', { id: 'a' });
  // the fake Claude Code lists aliases for 5.5 models the catalog does not have: they come in under their own ids
  assert.deepEqual(
    first.map((m) => [m.id, m.label, m.section]),
    [
      ['claude-sonnet-5-5', 'Sonnet 5.5', 'main'],
      ['claude-opus-9-1', 'Opus 9.1', 'main'],
      ['claude-sonnet-9', 'Sonnet 9', 'main'],
      ['claude-fable-5-2', 'Fable 5.2', 'main'],
      ['claude-opus-5-5', 'Opus 5.5', 'main'],
      ['claude-haiku-5-5', 'Haiku 5.5', 'main'],
      ['claude-opus-4-8', 'Opus 4.8', 'more'],
    ],
  );
  assert.ok(first.every((m) => m.kinds));
  await c.request('profiles.models', { id: 'a' });
  assert.equal(hits, 1);
  served = null;
  const fallback = await c.request('profiles.models', { id: 'a', refresh: true });
  assert.equal(hits, 2);
  assert.ok(
    fallback.some((m) => m.id === 'claude-opus-9-1'),
    'a failed fetch keeps the last good catalog',
  );
});

test('without a catalog ever fetched, the bundled one is used', async () => {
  const d = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'b', label: 'B', type: 'claude', color: 1, secretRef: 'keychain:ezai/catalog-b' });
  });
  try {
    await d.app.secrets.set('keychain:ezai/catalog-b', 'dummy');
    const cb = await connect(d);
    const m = await cb.request('profiles.models', { id: 'b' });
    assert.deepEqual(
      m.map((x) => x.id),
      ['claude-sonnet-5-5', ...BUNDLED_CATALOG.map((r) => r.id).filter((id) => id !== 'claude-sonnet-5-5')],
    );
    cb.close();
  } finally {
    await d.stop();
  }
});
