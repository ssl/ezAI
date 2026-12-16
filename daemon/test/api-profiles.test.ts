// API accounts: presets, the key in the secret store only, settings, and the env their code sessions get.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseConfig } from '../src/core/config.ts';
import { codexConfig, codexLabel } from '../src/lib/codex-config.ts';
import { modelServerChecks } from '../src/lib/model-server.ts';
import { type FakeProvider, startFakeProvider } from './fakes/fake-provider.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

const KEY = 'sk-ant-api03-SECRETSECRETSECRET';
const ROUTER_KEY = 'sk-or-v1-ROUTERROUTERROUTER';
const FAKE_KEY = 'sk-proj-FAKEFAKEFAKEFAKE';
const FAKE_MODELS = {
  data: [
    { id: 'gpt-a', name: 'GPT A', context_length: 128_000, max_output_tokens: 16_384, supported_parameters: ['tools'] },
    { id: 'gpt-small', name: 'GPT Small', context_length: 8192, supported_parameters: ['tools'] },
    { id: 'gpt-notools', name: 'No tools', supported_parameters: [] },
    { id: 'text-embedding-3', name: 'Embed' },
  ],
};
let td: TestDaemon;
let c: TestClient;
let fake: FakeProvider;
before(async () => {
  td = await startTestDaemon();
  c = await connect(td);
  fake = await startFakeProvider({ key: FAKE_KEY, models: FAKE_MODELS });
});
after(async () => {
  c.close();
  await td.stop();
  await fake.close();
});
const modelRequests = () => fake.requests.filter((r) => r.path.endsWith('/models')).length;
const cacheRows = (id: string) => td.app.db.prepare('SELECT COUNT(*) AS n FROM api_models WHERE profile_id = ?').get(id)?.n;
const read = (name: string) => readFileSync(join(td.home, name), 'utf8');

test('the preset list carries no internal fields', async () => {
  const presets = await c.request('profiles.apiPresets');
  assert.equal(presets.length, 12);
  const router = presets.find((p) => p.id === 'openrouter');
  assert.deepEqual(router, {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    codeProtocol: 'anthropic',
    codeBaseUrl: 'https://openrouter.ai/api',
    needsKey: true,
    local: false,
    thinkingSwitch: false,
    codeChoice: false,
    docs: 'https://openrouter.ai/docs',
  });
  assert.deepEqual(
    presets.filter((p) => p.thinkingSwitch).map((p) => p.id),
    ['vllm', 'custom'],
  );
  assert.deepEqual(
    presets.filter((p) => p.codeChoice).map((p) => p.id),
    ['lmstudio', 'vllm', 'custom'],
  );
  const api = (await c.request('profiles.providers')).find((p) => p.type === 'api');
  assert.deepEqual(api, { type: 'api', name: 'API', installed: true, version: null, install: null, docs: '', images: true });
});

test('add an API account: the key goes to the secret store only', async () => {
  assert.equal((await c.raw('profiles.addApi', { preset: 'anthropic', label: 'Nokey' })).error?.code, 'bad_request');
  assert.equal((await c.raw('profiles.addApi', { preset: 'nope', label: 'X', key: KEY })).error?.code, 'bad_request');
  assert.equal((await c.raw('profiles.addApi', { preset: 'custom', label: 'X', baseUrl: 'https://x.example' })).error?.code, 'bad_request');
  assert.equal(
    (await c.raw('profiles.addApi', { preset: 'openai', label: 'X', key: KEY, baseUrl: 'http://example.com/v1' })).error?.code,
    'bad_request',
  );
  const p = await c.request('profiles.addApi', {
    preset: 'anthropic',
    label: 'Claude API',
    key: KEY,
    models: [' claude-x ', 'claude-x', '  '],
  });
  assert.deepEqual([p.id, p.type, p.hasSecret, p.images], ['claude-api', 'api', true, true]);
  assert.deepEqual(p.api, {
    preset: 'anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    codeProtocol: 'anthropic',
    codeBaseUrl: 'https://api.anthropic.com',
    models: ['claude-x'],
    keyStored: true,
  });
  assert.deepEqual(p.kinds, { chat: { ok: true, images: true }, code: { ok: true, images: true } });
  assert.ok((await c.waitEvent('profiles.changed')).profiles.some((x) => x.id === 'claude-api'));
  assert.equal(await td.app.secrets.get('keychain:ezai/claude-api'), KEY);
  assert.ok(read('secrets.json').includes(KEY));
  const audit = await c.request('audit.list');
  assert.ok(audit.some((a) => JSON.stringify(a).includes('add api account Claude API (anthropic)')));
  for (const text of [read('config.json'), JSON.stringify(audit), JSON.stringify(await c.request('profiles.list'))])
    assert.ok(!text.includes(KEY));

  const local = await c.request('profiles.addApi', { preset: 'lmstudio', label: 'Studio', baseUrl: 'http://127.0.0.1:4321/v1/' });
  assert.equal(local.hasSecret, true);
  assert.equal(local.api?.codeBaseUrl, 'http://127.0.0.1:4321/v1');
  assert.equal(local.api?.wireApi, 'responses');
  assert.deepEqual(local.kinds, { chat: { ok: true, images: false }, code: { ok: true, images: false } });
});

test('replace and remove the key', async () => {
  await c.request('profiles.addApi', { preset: 'openrouter', label: 'Router', key: ROUTER_KEY });
  const p = await c.request('profiles.setApiKey', { id: 'router', key: `${ROUTER_KEY}2` });
  assert.equal(p.hasSecret, true);
  assert.equal(await td.app.secrets.get('keychain:ezai/router'), `${ROUTER_KEY}2`);
  assert.equal((await c.waitEvent('profile.updated', (e) => e.profile.id === 'router')).profile.hasSecret, true);
  // a provider that needs a key keeps one
  assert.equal((await c.raw('profiles.setApiKey', { id: 'router', key: null })).error?.code, 'bad_request');
  assert.equal((await c.raw('profiles.setApiKey', { id: 'claude-api', key: '' })).error?.code, 'bad_request');
  // a provider that works without a key still says whether one is stored
  const stored = await c.request('profiles.setApiKey', { id: 'studio', key: 'local-key' });
  assert.equal(stored.api?.keyStored, true);
  const cleared = await c.request('profiles.setApiKey', { id: 'studio', key: null });
  assert.equal(cleared.hasSecret, true);
  assert.equal(cleared.api?.keyStored, false);
  assert.equal(await td.app.secrets.get('keychain:ezai/studio'), null);
  assert.equal((await c.raw('profiles.setApiKey', { id: 'local', key: 'x' })).error?.code, 'bad_request');
  // a key goes over plain http only to this computer or a private network
  await c.request('profiles.addApi', { preset: 'custom', label: 'Plain', protocol: 'openai', baseUrl: 'http://example.com/v1' });
  assert.equal((await c.raw('profiles.setApiKey', { id: 'plain', key: 'sk-plain-0123456789' })).error?.code, 'bad_request');
  assert.equal(await td.app.secrets.get('keychain:ezai/plain'), null);
  await c.request('profiles.remove', { id: 'plain' });
});

test('update: endpoints and models of API accounts only, a new URL counts as new credentials', async () => {
  assert.equal((await c.raw('profiles.update', { id: 'local', baseUrl: 'https://x.example' })).error?.code, 'bad_request');
  assert.equal((await c.raw('profiles.update', { id: 'claude-api', wireApi: 'chat' })).error?.code, 'bad_request');
  assert.equal((await c.raw('profiles.update', { id: 'claude-api', baseUrl: 'http://example.com' })).error?.code, 'bad_request');
  const before = td.app.service('profiles').credentialVersion('studio');
  const p = await c.request('profiles.update', {
    id: 'studio',
    baseUrl: 'http://127.0.0.1:5555/v1',
    wireApi: 'chat',
    models: ['qwen', 'qwen'],
  });
  assert.deepEqual(
    [p.api?.baseUrl, p.api?.codeBaseUrl, p.api?.wireApi, p.api?.models],
    ['http://127.0.0.1:5555/v1', 'http://127.0.0.1:5555/v1', 'chat', ['qwen']],
  );
  assert.equal(td.app.service('profiles').credentialVersion('studio'), before + 1);
  await c.request('profiles.update', { id: 'studio', models: ['qwen', 'llama'] });
  assert.equal(td.app.service('profiles').credentialVersion('studio'), before + 1);
  const models = await c.request('profiles.models', { id: 'studio', refresh: true });
  assert.deepEqual(
    models.map((m) => [m.id, m.group, m.profileType, m.kinds?.chat.ok, m.kinds?.code.reason]),
    [
      ['qwen', 'Added', 'api', true, 'no_code_client'],
      ['llama', 'Added', 'api', true, 'no_code_client'],
    ],
  );
  // Codex no longer speaks Chat Completions
  assert.equal(p.kinds.code.reason, 'no_code_client');
  assert.equal(td.app.service('profiles').defaultModel('studio', 'code'), '');
  assert.equal(td.app.service('profiles').defaultModel('studio', 'chat'), 'qwen');
  await c.request('profiles.update', { id: 'studio', wireApi: 'responses' });
  assert.equal(td.app.service('profiles').defaultModel('studio', 'code'), 'qwen');
  await c.request('profiles.update', { id: 'studio', wireApi: 'chat' });
});

test('images and thinking: set at creation, changed and reset, thinking only where the server takes it', async () => {
  const p = await c.request('profiles.addApi', {
    preset: 'vllm',
    label: 'Qwen',
    images: true,
    thinking: false,
  });
  assert.deepEqual([p.api?.images, p.api?.thinking, p.kinds.chat.images], [true, false, true]);
  const profiles = td.app.service('profiles');
  assert.equal((await profiles.apiTarget('qwen', 'any')).thinking, false);
  assert.equal((await profiles.apiTarget('qwen', 'any')).images, true);

  const back = await c.request('profiles.update', { id: 'qwen', images: null, thinking: true });
  assert.deepEqual([back.api?.images, back.api?.thinking, back.kinds.chat.images], [undefined, undefined, false]);
  assert.equal((await profiles.apiTarget('qwen', 'any')).thinking, undefined);
  const cfg = JSON.parse(read('config.json')).profiles.find((x: { id: string }) => x.id === 'qwen');
  assert.deepEqual([cfg.images, cfg.thinking], [undefined, undefined]);
  // a field left out keeps its value
  await c.request('profiles.update', { id: 'qwen', images: false });
  assert.equal((await c.request('profiles.update', { id: 'qwen', models: ['m'] })).api?.images, false);

  for (const params of [
    { id: 'router', thinking: false },
    { id: 'claude-api', thinking: false },
    { id: 'local', images: true },
  ])
    assert.equal((await c.raw('profiles.update', params)).error?.code, 'bad_request', JSON.stringify(params));
  assert.equal((await c.raw('profiles.addApi', { preset: 'openai', label: 'X', key: KEY, thinking: false })).error?.code, 'bad_request');
  const custom = { preset: 'custom', label: 'Y', baseUrl: 'http://127.0.0.1:9/v1', thinking: false } as const;
  assert.equal((await c.raw('profiles.addApi', { ...custom, protocol: 'anthropic' })).error?.code, 'bad_request');
  assert.equal((await c.request('profiles.addApi', { ...custom, protocol: 'openai' })).api?.thinking, false);
  await c.request('profiles.remove', { id: 'y' });
  await c.request('profiles.remove', { id: 'qwen' });
});

test('probeApi checks its input before it asks the provider', async () => {
  assert.equal((await c.raw('profiles.probeApi', { preset: 'custom', baseUrl: 'https://x.example' })).error?.code, 'bad_request');
  assert.equal(
    (await c.raw('profiles.probeApi', { preset: 'openai', key: 'k', baseUrl: 'http://example.com/v1' })).error?.code,
    'bad_request',
  );
  // the stored key of an account is never sent to a URL the caller names
  const res = await c.raw('profiles.probeApi', { preset: 'openai', baseUrl: `${fake.url}/v1`, id: 'router' });
  assert.equal(res.error?.code, 'bad_request');
  assert.ok(!fake.requests.some((r) => JSON.stringify(r.headers).includes(ROUTER_KEY)));
});

test('a refused update changes nothing, not even the endpoint in memory', async () => {
  const profiles = td.app.service('profiles');
  const version = profiles.credentialVersion('router');
  const res = await c.raw('profiles.update', {
    id: 'router',
    baseUrl: 'https://elsewhere.example/v1',
    models: ['m'],
    additionalDirectories: ['/definitely/not/a/root'],
  });
  assert.equal(res.error?.code, 'forbidden');
  assert.equal((await profiles.apiTarget('router', 'x')).baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(profiles.get('router').models, undefined);
  assert.equal(profiles.credentialVersion('router'), version);
});

test('a keyless Anthropic-compatible account still gives Claude Code a credential', async () => {
  await c.request('profiles.addApi', { preset: 'custom', label: 'Keyless', protocol: 'anthropic', baseUrl: fake.url });
  const env = await td.app.service('profiles').envFor('keyless', { model: 'm' });
  assert.equal(env.ANTHROPIC_BASE_URL, fake.url);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'ezai');
  assert.equal(env.ANTHROPIC_API_KEY, '');
  await c.request('profiles.remove', { id: 'keyless' });
});

test('a code session on a local model server another user holds does not start', async () => {
  const port = Number(new URL(fake.url).port);
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  const tcp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:${hex} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1001 0 1 1 0 100 0 0 10 0\n`;
  await c.request('profiles.addApi', { preset: 'custom', label: 'Squatted', protocol: 'anthropic', baseUrl: fake.url });
  const saved = td.app.config.ollamaUrl;
  td.app.config.ollamaUrl = fake.url;
  td.app.config.profiles.push({ id: 'squat-ollama', label: 'Local', type: 'ollama', color: 4 });
  modelServerChecks.ok.clear();
  modelServerChecks.io = { platform: 'linux', uid: 1000, read: async (f) => (f === '/proc/net/tcp' ? tcp : '') };
  try {
    const refused = { code: 'unavailable', message: new RegExp(`Port ${port} on 127\\.0\\.0\\.1 is held by another user`) };
    await assert.rejects(td.app.service('profiles').envFor('squatted', { model: 'm' }), refused);
    await assert.rejects(td.app.service('profiles').envFor('squat-ollama'), refused);
  } finally {
    modelServerChecks.io = undefined;
    modelServerChecks.ok.clear();
    td.app.config.ollamaUrl = saved;
    td.app.config.profiles = td.app.config.profiles.filter((p) => p.id !== 'squat-ollama');
    await c.request('profiles.remove', { id: 'squatted' });
  }
});

test("env of an Anthropic-compatible code session: the key reaches only that profile, never the daemon's own", async () => {
  const saved = { a: process.env.ANTHROPIC_API_KEY, o: process.env.OPENAI_API_KEY };
  process.env.ANTHROPIC_API_KEY = 'leak';
  process.env.OPENAI_API_KEY = 'leak';
  try {
    const profiles = td.app.service('profiles');
    const direct = await profiles.envFor('claude-api', { model: 'claude-x' });
    assert.equal(direct.ANTHROPIC_API_KEY, KEY);
    assert.equal(direct.ANTHROPIC_BASE_URL, 'https://api.anthropic.com');
    assert.equal(direct.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(direct.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
    assert.equal(direct.CLAUDE_CONFIG_DIR, join(td.home, 'api-claude-api'));
    assert.equal(statSync(direct.CLAUDE_CONFIG_DIR).mode & 0o777, 0o700);
    const router = await profiles.envFor('router', { model: 'deepseek/deepseek-chat' });
    assert.equal(router.ANTHROPIC_AUTH_TOKEN, `${ROUTER_KEY}2`);
    assert.equal(router.ANTHROPIC_API_KEY, '');
    assert.equal(router.ANTHROPIC_BASE_URL, 'https://openrouter.ai/api');
    for (const k of [
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'CLAUDE_CODE_SUBAGENT_MODEL',
    ])
      assert.equal(router[k], 'deepseek/deepseek-chat');
    for (const env of [direct, router]) assert.ok(!Object.values(env).includes('leak'));
    const target = await profiles.apiTarget('router', 'x');
    assert.deepEqual(target, {
      protocol: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      key: `${ROUTER_KEY}2`,
      auth: 'bearer',
      images: false,
      maxTokens: 8192,
    });
    await c.request('profiles.addApi', { preset: 'deepseek', label: 'Gone', key: 'k-gone' });
    await td.app.secrets.delete('keychain:ezai/gone');
    await assert.rejects(profiles.envFor('gone'), { code: 'unavailable' });
    await assert.rejects(profiles.apiTarget('gone'), { code: 'unavailable' });
  } finally {
    process.env.ANTHROPIC_API_KEY = saved.a;
    process.env.OPENAI_API_KEY = saved.o;
    if (saved.a === undefined) delete process.env.ANTHROPIC_API_KEY;
    if (saved.o === undefined) delete process.env.OPENAI_API_KEY;
  }
});

test('every profile reports what each kind can do', async () => {
  const list = await c.request('profiles.list');
  const local = list.find((p) => p.id === 'local');
  assert.deepEqual(local?.kinds, { chat: { ok: true, images: true }, code: { ok: true, images: true } });
});

test('config: an api profile parses, an unknown preset does not', () => {
  const profile = { id: 'r', label: 'R', type: 'api', color: 1, preset: 'openrouter', protocol: 'openai', codeProtocol: 'anthropic' };
  assert.equal(parseConfig(JSON.stringify({ profiles: [profile] }), 'c.json').profiles?.[0]?.preset, 'openrouter');
  assert.throws(() => parseConfig(JSON.stringify({ profiles: [{ ...profile, preset: 'nope' }] }), 'c.json'), /preset/);
  assert.throws(() => parseConfig(JSON.stringify({ profiles: [{ ...profile, wireApi: 'grpc' }] }), 'c.json'), /wireApi/);
});

test('probeApi lists the models with what each kind can do, and saves nothing', async () => {
  const baseUrl = `${fake.url}/v1`;
  const before = (await c.request('profiles.list')).length;
  const res = await c.request('profiles.probeApi', { preset: 'openai', baseUrl, key: FAKE_KEY });
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.models.map((m) => [m.id, m.group, m.contextWindow, m.tools, m.kinds?.code.ok, m.kinds?.code.reason]),
    [
      ['gpt-a', 'Provider', 128_000, true, true, undefined],
      ['gpt-small', 'Provider', 8192, true, false, 'context_small'],
      ['gpt-notools', 'Provider', undefined, false, false, 'no_tools'],
    ],
  );
  assert.equal(fake.requests.at(-1)?.headers.authorization, `Bearer ${FAKE_KEY}`);
  const wrong = await c.request('profiles.probeApi', { preset: 'openai', baseUrl, key: 'sk-wrong-key-0123456789' });
  assert.equal(wrong.ok, false);
  assert.deepEqual(wrong.models, []);
  assert.match(wrong.error ?? '', /^401 /);
  assert.ok(!wrong.error?.includes('wrong-key-0123'));
  assert.equal((await c.request('profiles.list')).length, before);
  assert.equal(td.app.db.prepare('SELECT COUNT(*) AS n FROM api_models').get()?.n, 0);
});

test('an OpenAI-compatible account: the model cache, refresh, stale and manual models', async () => {
  await c.request('profiles.addApi', { preset: 'openai', label: 'Fake', baseUrl: `${fake.url}/v1`, key: FAKE_KEY });

  fake.requests.length = 0;
  const first = await c.request('profiles.models', { id: 'fake' });
  assert.deepEqual(
    first.map((m) => m.id),
    ['gpt-a', 'gpt-small', 'gpt-notools'],
  );
  await c.request('profiles.models', { id: 'fake' });
  assert.equal(modelRequests(), 1);
  await c.request('profiles.models', { id: 'fake', refresh: true });
  assert.equal(modelRequests(), 2);

  const profiles = td.app.service('profiles');
  assert.deepEqual(await profiles.availability('fake', 'code', 'gpt-notools'), { ok: false, reason: 'no_tools', images: false });
  assert.deepEqual(await profiles.availability('fake', 'code', 'gpt-small'), { ok: false, reason: 'context_small', images: false });
  assert.deepEqual(await profiles.availability('fake', 'code', 'typed-by-hand'), { ok: true, images: false });
  assert.equal(profiles.defaultModel('fake', 'code'), 'gpt-a');
  assert.equal((await profiles.apiTarget('fake', 'gpt-a')).images, true);
  // the reply may be as long as the model allows
  assert.equal((await profiles.apiTarget('fake', 'gpt-a')).maxTokens, 16_384);
  assert.equal((await profiles.apiTarget('fake', 'gpt-small')).maxTokens, 8192);

  fake.set({ modelsStatus: 500, models: { error: { message: 'down for maintenance' } } });
  await c.request('profiles.update', { id: 'fake', models: ['extra', 'gpt-a'] });
  const stale = await c.request('profiles.models', { id: 'fake', refresh: true });
  assert.deepEqual(
    stale.map((m) => [m.id, m.group]),
    [
      ['gpt-a', 'Provider'],
      ['gpt-small', 'Provider'],
      ['gpt-notools', 'Provider'],
      ['extra', 'Added'],
    ],
  );
  assert.deepEqual(stale.at(-1)?.kinds?.code, { ok: true, images: false });

  const test = await c.request('profiles.test', { id: 'fake' });
  assert.equal(test.ok, false);
  assert.match(test.error ?? '', /down for maintenance/);
  fake.set({ modelsStatus: 200, models: FAKE_MODELS });
  assert.deepEqual(await c.request('profiles.test', { id: 'fake' }), { ok: true, detail: `3 models at ${new URL(fake.url).host}` });
  await c.request('profiles.setApiKey', { id: 'fake', key: 'sk-proj-NOTTHEKEY-12345' });
  const refused = await c.request('profiles.test', { id: 'fake' });
  assert.equal(refused.ok, false);
  assert.ok(!refused.error?.includes('NOTTHEKEY'));
  await c.request('profiles.setApiKey', { id: 'fake', key: FAKE_KEY });
});

test('nothing cached, nothing added and the provider down: unavailable, so the app can offer manual add', async () => {
  fake.set({ key: null, modelsStatus: 503, models: { error: { message: 'overloaded' } } });
  try {
    await c.request('profiles.addApi', { preset: 'vllm', label: 'Empty', baseUrl: `${fake.url}/v1` });
    const res = await c.raw('profiles.models', { id: 'empty' });
    assert.equal(res.error?.code, 'unavailable');
    assert.match(res.error?.message ?? '', /overloaded/);
    assert.equal(td.app.service('profiles').defaultModel('empty', 'chat'), '');
  } finally {
    fake.set({ key: FAKE_KEY, modelsStatus: 200, models: FAKE_MODELS });
  }
});

test('a new base URL emits profile.updated and drops the cached list; remove drops the key and the list', async () => {
  await c.request('profiles.models', { id: 'fake', refresh: true });
  assert.equal(cacheRows('fake'), 1);
  await c.request('profiles.update', { id: 'fake', baseUrl: `${fake.url}/v1/` });
  assert.equal(cacheRows('fake'), 1); // the same URL once normalized
  await c.request('profiles.update', { id: 'fake', baseUrl: `${fake.url}/other/v1` });
  assert.equal((await c.waitEvent('profile.updated', (e) => e.profile.api?.baseUrl === `${fake.url}/other/v1`)).profile.id, 'fake');
  assert.equal(cacheRows('fake'), 0);
  await c.request('profiles.models', { id: 'fake' });
  assert.equal(fake.requests.at(-1)?.path, '/other/v1/models');
  assert.equal(cacheRows('fake'), 1);
  await c.request('profiles.remove', { id: 'fake' });
  assert.equal(cacheRows('fake'), 0);
  assert.equal(await td.app.secrets.get('keychain:ezai/fake'), null);
  assert.ok(!read('secrets.json').includes(FAKE_KEY));
});

test('env of an OpenAI-compatible code session: Codex config names the key variable, the key is only in the env', async () => {
  const saved = { a: process.env.ANTHROPIC_API_KEY, o: process.env.OPENAI_API_KEY };
  process.env.ANTHROPIC_API_KEY = 'leak';
  process.env.OPENAI_API_KEY = 'leak';
  try {
    const profiles = td.app.service('profiles');
    await c.request('profiles.addApi', { preset: 'openai', label: 'Codex "API"', key: FAKE_KEY });
    const env = await profiles.envFor('codex-api', { model: 'gpt-a' });
    const home = join(td.home, 'api-codex-api');
    assert.equal(env.CODEX_HOME, home);
    assert.equal(env.EZAI_API_KEY, FAKE_KEY);
    assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    const file = join(home, 'config.toml');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(
      readFileSync(file, 'utf8'),
      [
        '# Written by ezAI for this account; changes are overwritten.',
        'model_provider = "ezai"',
        '',
        '[model_providers.ezai]',
        'name = "Codex \\"API\\""',
        'base_url = "https://api.openai.com/v1"',
        'env_key = "EZAI_API_KEY"',
        'wire_api = "responses"',
        'stream_idle_timeout_ms = 1800000',
        '',
      ].join('\n'),
    );
    assert.ok(!readFileSync(file, 'utf8').includes(FAKE_KEY));

    // nothing listens on 5555: count it as checked and mine
    modelServerChecks.ok.set('127.0.0.1:5555', Date.now() + 60_000);
    const studio = await profiles.envFor('studio');
    const toml = readFileSync(join(studio.CODEX_HOME ?? '', 'config.toml'), 'utf8');
    assert.match(toml, /wire_api = "chat"/);
    assert.match(toml, /base_url = "http:\/\/127\.0\.0\.1:5555\/v1"/);
    assert.ok(!toml.includes('env_key'));
    assert.equal(studio.EZAI_API_KEY, undefined);
    for (const e of [env, studio]) assert.ok(!Object.values(e).includes('leak'));
    assert.ok(!existsSync(join(home, `config.toml.${process.pid}.tmp`)));
  } finally {
    process.env.ANTHROPIC_API_KEY = saved.a;
    process.env.OPENAI_API_KEY = saved.o;
    if (saved.a === undefined) delete process.env.ANTHROPIC_API_KEY;
    if (saved.o === undefined) delete process.env.OPENAI_API_KEY;
  }
});

test('the Codex config refuses control characters; a label loses them', () => {
  const p = { label: 'x', baseUrl: 'https://x.example/v1', wireApi: 'responses', withKey: false } as const;
  assert.throws(() => codexConfig({ ...p, label: 'a\nmodel_provider = "openai"' }), { code: 'bad_request' });
  assert.throws(() => codexConfig({ ...p, label: '\ud800' }), { code: 'bad_request' });
  assert.equal(codexLabel('a\nb\u0000c'), 'a b c');
  assert.match(codexConfig({ ...p, label: codexLabel('a\nb') }), /^name = "a b"$/m);
});

test('a vLLM-like server: the code engine is the one whose API answers, tested before and after adding', async () => {
  const local = await startFakeProvider({ models: FAKE_MODELS, responses: 'role' });
  try {
    const baseUrl = `${local.url}/v1`;
    // Codex's developer message is refused, the Anthropic route counts tokens: Claude Code on the address without /v1
    const probed = await c.request('profiles.probeApi', { preset: 'vllm', baseUrl });
    assert.equal(probed.ok, true);
    assert.equal(probed.code?.codeProtocol, 'anthropic');
    assert.equal(probed.code?.codeBaseUrl, local.url);
    assert.deepEqual([probed.code?.responses, probed.code?.messages], [false, true]);
    assert.match(probed.code?.detail ?? '', /^Responses: 400 Unexpected message role/);
    assert.equal(probed.models[0]?.kinds?.code.ok, true);
    const asked = local.requests.find((r) => r.path === '/v1/responses');
    assert.ok(isDeveloperFirst(asked?.body));

    // added without a pick: the daemon tests on its own
    const p = await c.request('profiles.addApi', { preset: 'vllm', label: 'Box', baseUrl });
    assert.deepEqual(
      [p.api?.codeProtocol, p.api?.codeBaseUrl, p.api?.wireApi, p.api?.code, p.api?.local],
      ['anthropic', local.url, undefined, undefined, true],
    );

    // a newer server takes developer messages: the test says Codex, and saving it moves code back to /v1
    local.set({ responses: 'ok' });
    const again = await c.request('profiles.checkCode', { id: p.id });
    assert.deepEqual([again?.codeProtocol, again?.codeBaseUrl, again?.detail], ['openai', baseUrl, undefined]);
    const codex = await c.request('profiles.update', { id: p.id, codeProtocol: 'openai' });
    assert.deepEqual([codex.api?.codeProtocol, codex.api?.codeBaseUrl, codex.api?.wireApi], ['openai', baseUrl, 'responses']);

    // neither API: chat only, and code says why
    local.set({ responses: 'missing', countTokens: false });
    const none = await c.request('profiles.checkCode', { id: p.id });
    assert.equal(none?.codeProtocol, null);
    assert.equal(none?.codeBaseUrl, undefined);
    const chatOnly = await c.request('profiles.update', { id: p.id, codeProtocol: 'none' });
    assert.equal(chatOnly.api?.code, false);
    assert.deepEqual(chatOnly.kinds.code, { ok: false, reason: 'no_code_api', images: false });
    assert.equal(chatOnly.kinds.chat.ok, true);
    const back = await c.request('profiles.update', { id: p.id, codeProtocol: 'anthropic' });
    assert.deepEqual([back.api?.code, back.api?.codeProtocol, back.api?.codeBaseUrl], [undefined, 'anthropic', local.url]);
    await c.request('profiles.remove', { id: p.id });
  } finally {
    await local.close();
  }
});

test('only a local or custom OpenAI-compatible server has its code engine picked or tested', async () => {
  const p = await c.request('profiles.addApi', { preset: 'openai', label: 'Fixed', key: FAKE_KEY, baseUrl: `${fake.url}/v1` });
  try {
    assert.equal(p.api?.codeProtocol, 'openai');
    assert.equal(fake.requests.filter((r) => r.path.endsWith('/responses')).length, 0);
    assert.equal((await c.raw('profiles.update', { id: p.id, codeProtocol: 'anthropic' })).error?.code, 'bad_request');
    assert.equal((await c.raw('profiles.checkCode', { id: p.id })).error?.code, 'bad_request');
    assert.equal(
      (await c.raw('profiles.addApi', { preset: 'openai', label: 'X', key: FAKE_KEY, codeProtocol: 'anthropic' })).error?.code,
      'bad_request',
    );
    const probed = await c.request('profiles.probeApi', { preset: 'openai', baseUrl: `${fake.url}/v1`, key: FAKE_KEY });
    assert.equal(probed.code, undefined);
  } finally {
    await c.request('profiles.remove', { id: p.id });
  }
});

function isDeveloperFirst(body: unknown): boolean {
  const input = typeof body === 'object' && body !== null && 'input' in body ? body.input : null;
  return Array.isArray(input) && input[0]?.role === 'developer';
}
