import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { MODEL_CATALOG, mergeModels } from '../src/lib/claude-models.ts';
import { validateEnv, windowsFromInfo } from '../src/modules/profiles.ts';
import { connect, must, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

let td: TestDaemon;
let c: TestClient;
let cwd: string;
// a listener of this user where the local profile looks for Ollama: envFor('local') checks who holds the port
let ollama: Server;
before(async () => {
  ollama = createServer((_req, res) => res.end('{}'));
  await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', r));
  td = await startTestDaemon((cfg) => {
    cfg.ollamaUrl = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`;
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/settings-a' });
  });
  await td.app.secrets.set('keychain:ezai/settings-a', 'dummy');
  cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
  ollama.close();
});
const limitsOf = async (profileId: string) =>
  must(
    (await c.request('profiles.limits')).find((l) => l.profileId === profileId),
    `limits of ${profileId}`,
  );
const idle = (sid: string) => c.waitEvent('session.updated', (e) => e.session.id === sid && e.session.status === 'idle');

test('catalogue merge: live group first, fixed catalogue after, labels derived', () => {
  const m = mergeModels([{ value: 'sonnet', displayName: 'Sonnet', description: 'd' }]);
  assert.equal(m[0]?.group, 'Claude Code');
  assert.equal(m[0]?.description, 'd');
  assert.ok(m.slice(1).every((x) => x.group === 'All models'));
  assert.equal(MODEL_CATALOG.length, 14);
  assert.equal(m.find((x) => x.id === 'claude-opus-4-8')?.label, 'Opus 4.8');
  assert.equal(m.find((x) => x.id === 'claude-opus-5')?.label, 'Opus 5');
});

test('profiles.models returns both model groups', async () => {
  const m = await c.request('profiles.models', { id: 'a' });
  assert.deepEqual(
    m.filter((x) => x.group === 'Claude Code').map((x) => x.id),
    ['sonnet', 'opus', 'haiku'],
  );
  assert.ok(m.some((x) => x.group === 'All models' && x.label === 'Opus 4.8'));
});

test('limit storage: windows parsed, stored per profile, event emitted', async () => {
  const w = windowsFromInfo(
    {
      status: 'allowed',
      unifiedWindows: {
        five_hour: { utilization: 0.5, resetsAt: 1800000000, status: 'allowed' },
        seven_day: { utilization: 0.2, resetsAt: 1800500000, status: 'allowed_warning' },
      },
    },
    'T',
  );
  assert.deepEqual(
    w.map((x) => x.key),
    ['five_hour', 'seven_day'],
  );
  assert.equal(w[0]?.resetsAt, new Date(1800000000_000).toISOString());
  const fb = windowsFromInfo({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.3, resetsAt: 1800000000 }, 'T');
  assert.equal(fb[0]?.utilization, 0.3);
  assert.deepEqual(windowsFromInfo({}, 'T'), []);

  assert.deepEqual((await limitsOf('a')).windows, []);
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'hi' });
  await idle(s.id);
  const ev = await c.waitEvent('profile.limits', (e) => e.profileId === 'a');
  assert.equal(ev.windows[0]?.key, 'seven_day');
  const l = await limitsOf('a');
  assert.equal(l.windows.length, 1);
  assert.equal(l.windows[0]?.utilization, 0.1);
  assert.ok(l.windows[0]?.resetsAt && l.windows[0]?.updatedAt);
  assert.ok(!(await c.request('profiles.limits')).some((x) => x.profileId === 'local'));
  const r = await c.request('profiles.refreshLimits', { id: 'a' });
  assert.equal(r.windows[0]?.key, 'seven_day');
  assert.equal((await c.raw('profiles.refreshLimits', { id: 'local' })).error?.code, 'bad_request');
});

test('env entries with a bad name or an oversize value are rejected', () => {
  assert.deepEqual(validateEnv({ FOO_1: 'x' }), { FOO_1: 'x' });
  for (const bad of ['foo', '1A', 'HOME', 'PATH', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_X']) {
    assert.throws(() => validateEnv({ [bad]: 'x' }), /env|invalid/, bad);
  }
  assert.throws(() => validateEnv({ BIG: 'x'.repeat(4097) }), /4 KB/);
});

test('profiles.update stores env and additional directories, and envFor and get return them', async () => {
  const dir = join(td.home, 'extra');
  mkdirSync(dir);
  const p = await c.request('profiles.update', { id: 'a', env: { MY_VAR: '1' }, additionalDirectories: [dir], label: 'A2' });
  assert.equal(p.label, 'A2');
  assert.deepEqual(p.env, { MY_VAR: '1' });
  assert.deepEqual((await c.waitEvent('profile.updated', (e) => e.profile.id === 'a')).profile, p);
  assert.equal((await c.request('profiles.get', { id: 'a' })).additionalDirectories?.length, 1);
  assert.equal((await td.app.service('profiles').envFor('a')).MY_VAR, '1');
  assert.equal((await c.raw('profiles.update', { id: 'a', env: { HOME: '/x' } })).error?.code, 'bad_request');
  assert.equal((await c.raw('profiles.update', { id: 'a', additionalDirectories: ['/etc'] })).error?.code, 'forbidden');
  assert.equal((await c.raw('profiles.update', { id: 'zzz', label: 'x' })).error?.code, 'not_found');
  assert.ok(!('env' in (await c.request('profiles.update', { id: 'a', env: {} }))));
  // the schema: env is a map of strings, a colour one of the 8 tokens
  for (const env of [[], 'x', { MY_VAR: 1 }, { MY_VAR: null }])
    assert.equal((await c.raw('profiles.update', { id: 'a', env })).error?.code, 'bad_request', JSON.stringify(env));
  for (const color of [0, 9, 15])
    assert.equal((await c.raw('profiles.update', { id: 'a', color })).error?.code, 'bad_request', String(color));
  assert.equal((await c.request('profiles.update', { id: 'a', color: 8 })).color, 8);
});

test('an API key in the daemon environment never reaches a session: it is blank for a Claude and for a local profile', async (t) => {
  const before = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-from-the-daemon';
  t.after(() => {
    if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = before;
  });
  const claude = await td.app.service('profiles').envFor('a');
  assert.equal(claude.ANTHROPIC_API_KEY, '');
  assert.equal(claude.CLAUDE_CODE_OAUTH_TOKEN, 'dummy');
  const local = await td.app.service('profiles').envFor('local');
  assert.equal(local.ANTHROPIC_API_KEY, '');
  assert.equal(local.ANTHROPIC_AUTH_TOKEN, 'ollama');
});

test('profiles.mcp returns an empty list for a profile without MCP servers', async () => {
  assert.deepEqual(await c.request('profiles.mcp', { id: 'a' }), []);
});
