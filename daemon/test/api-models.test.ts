import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fetchApiModels } from '../src/lib/api-models.ts';
import type { ApiTarget } from '../src/lib/api-presets.ts';
import { type FakeProvider, startFakeProvider } from './fakes/fake-provider.ts';

const KEY = 'sk-test-MODELSMODELSMODELS';
let fake: FakeProvider;
let other: FakeProvider;
before(async () => {
  fake = await startFakeProvider();
  other = await startFakeProvider();
});
after(async () => {
  await fake.close();
  await other.close();
});

const target = (protocol: ApiTarget['protocol'], key: string | null = null, path = protocol === 'openai' ? '/v1' : ''): ApiTarget => ({
  protocol,
  baseUrl: `${fake.url}${path}`,
  key,
  auth: protocol === 'anthropic' ? 'x-api-key' : 'bearer',
  images: false,
  maxTokens: 8192,
});
const reset = (s: Parameters<FakeProvider['set']>[0]) => {
  fake.set({ key: null, modelsStatus: 200, redirectTo: null, modelsPath: null, ...s });
  fake.requests.length = 0;
};

test('OpenRouter: tools from supported_parameters, images from input_modalities, context_length', async () => {
  reset({
    models: {
      data: [
        {
          id: 'anthropic/claude-x',
          name: 'Claude X',
          context_length: 200_000,
          supported_parameters: ['tools', 'max_tokens'],
          architecture: { input_modalities: ['text', 'image'] },
          top_provider: { max_completion_tokens: 64_000 },
        },
        {
          id: 'meta/tiny',
          name: 'Tiny',
          context_length: 8192,
          supported_parameters: ['max_tokens'],
          architecture: { input_modalities: ['text'] },
        },
        { id: 'openai/text-embedding-3-small', name: 'Embed' },
      ],
    },
  });
  assert.deepEqual(await fetchApiModels(target('openai')), [
    { id: 'anthropic/claude-x', label: 'Claude X', contextWindow: 200_000, maxOutput: 64_000, tools: true, images: true },
    { id: 'meta/tiny', label: 'Tiny', contextWindow: 8192, tools: false, images: false },
  ]);
  assert.equal(fake.requests[0]?.path, '/v1/models');
});

test('Mistral capabilities, Groq context_window, vLLM max_model_len, top_provider, unknown facts stay unknown', async () => {
  reset({
    models: {
      data: [
        { id: 'mistral-large', capabilities: { completion_chat: true, function_calling: true, vision: false }, max_context_length: 131072 },
        { id: 'mistral-ocr', capabilities: { completion_chat: false } },
        { id: 'llama-3.3-70b', context_window: 131072 },
        { id: 'whisper-large-v3', context_window: 448 },
        { id: '/models/qwen', max_model_len: 32768 },
        { id: 'routed', top_provider: { context_length: 65536 } },
        { id: 'nomic-text-v1', type: 'embeddings' },
        { id: 'plain' },
        { name: 'no id' },
      ],
    },
  });
  assert.deepEqual(await fetchApiModels(target('openai')), [
    { id: 'mistral-large', label: 'mistral-large', contextWindow: 131072, tools: true, images: false },
    { id: 'llama-3.3-70b', label: 'llama-3.3-70b', contextWindow: 131072 },
    { id: '/models/qwen', label: '/models/qwen', contextWindow: 32768 },
    { id: 'routed', label: 'routed', contextWindow: 65536 },
    { id: 'plain', label: 'plain' },
  ]);
});

test('Together: a bare array, only chat, language and code types', async () => {
  reset({
    models: [
      { id: 'meta-llama/Llama-3', display_name: 'Llama 3', type: 'chat', context_length: 8192 },
      { id: 'codellama', type: 'code' },
      { id: 'BAAI/bge', type: 'embedding' },
      { id: 'flux', type: 'image' },
      { id: 'reranker', type: 'rerank' },
    ],
  });
  assert.deepEqual(
    (await fetchApiModels(target('openai'))).map((m) => [m.id, m.label]),
    [
      ['meta-llama/Llama-3', 'Llama 3'],
      ['codellama', 'codellama'],
    ],
  );
});

test('Anthropic: x-api-key, limit=1000, pages through after_id, the context and output limits', async () => {
  reset({
    key: KEY,
    models: [
      {
        data: [{ id: 'claude-a', display_name: 'Claude A', type: 'model', max_input_tokens: 1_000_000, max_tokens: 128_000 }],
        has_more: true,
        last_id: 'claude-a',
      },
      { data: [{ id: 'claude-b', display_name: 'Claude B', type: 'model' }], has_more: false, last_id: 'claude-b' },
    ],
  });
  assert.deepEqual(await fetchApiModels(target('anthropic', KEY)), [
    { id: 'claude-a', label: 'Claude A', contextWindow: 1_000_000, maxOutput: 128_000 },
    { id: 'claude-b', label: 'Claude B' },
  ]);
  assert.deepEqual(
    fake.requests.map((r) => [r.path, r.search, r.headers['x-api-key'], r.headers['anthropic-version'], r.headers.authorization]),
    [
      ['/v1/models', '?limit=1000', KEY, '2023-06-01', undefined],
      ['/v1/models', '?limit=1000&after_id=claude-a', KEY, '2023-06-01', undefined],
    ],
  );
});

test('a 404 tries the other form of the path once', async () => {
  reset({ models: { data: [{ id: 'm' }] }, modelsPath: '/v1/models' });
  assert.deepEqual(
    (await fetchApiModels(target('openai', null, ''))).map((m) => m.id),
    ['m'],
  );
  assert.deepEqual(
    fake.requests.map((r) => r.path),
    ['/models', '/v1/models'],
  );
  reset({ models: { data: [{ id: 'm' }] }, modelsPath: '/models' });
  assert.deepEqual(
    (await fetchApiModels(target('anthropic'))).map((m) => m.id),
    ['m'],
  );
  reset({ models: { data: [] }, modelsPath: '/nowhere' });
  await assert.rejects(fetchApiModels(target('openai')), { code: 'unavailable', message: /^404 / });
  assert.equal(fake.requests.length, 2);
});

test('a refused key: unavailable with the provider message and the key redacted', async () => {
  reset({ key: 'the-right-key-123' });
  await assert.rejects(fetchApiModels(target('openai', KEY)), (e: Error & { code?: string }) => {
    assert.equal(e.code, 'unavailable');
    assert.match(e.message, /^401 Incorrect API key provided: …$/);
    assert.ok(!e.message.includes(KEY.slice(4, 16)));
    return true;
  });
  reset({ modelsStatus: 500, models: { error: { message: `boom for ${KEY}` } } });
  await assert.rejects(fetchApiModels(target('openai', KEY)), { code: 'unavailable', message: '500 boom for …' });
});

test('a redirect is refused, so the key never reaches the other host', async () => {
  reset({ redirectTo: `${other.url}/v1/models` });
  other.requests.length = 0;
  await assert.rejects(fetchApiModels(target('openai', KEY)), { code: 'unavailable' });
  assert.equal(fake.requests.length, 1);
  assert.equal(other.requests.length, 0);
});

test('an unreachable provider is unavailable, not a crash', async () => {
  await assert.rejects(fetchApiModels({ ...target('openai'), baseUrl: 'http://127.0.0.1:1/v1' }), {
    code: 'unavailable',
    message: /not reachable at 127\.0\.0\.1:1\b/,
  });
});

test('llama.cpp: the context a request gets comes from /props, not the trained context its model list reports', async () => {
  const models = {
    data: [
      { id: 'qwen4', meta: { n_ctx_train: 262_144 } },
      { id: 'listed', context_length: 4096 },
    ],
  };
  try {
    reset({ models, key: KEY, llamaCppContext: 65_536 });
    const list = await fetchApiModels(target('openai', KEY));
    assert.deepEqual(
      list.map((m) => [m.id, m.contextWindow]),
      [
        ['qwen4', 65_536],
        ['listed', 4096],
      ],
    );
    const props = fake.requests.find((r) => r.path === '/props');
    assert.equal(props?.headers.authorization, `Bearer ${KEY}`, '/props is asked with the key, at the root of the server');

    // another server is not asked
    reset({ models, llamaCppContext: null });
    assert.equal((await fetchApiModels(target('openai')))[0]?.contextWindow, undefined);
    assert.ok(!fake.requests.some((r) => r.path === '/props'));
  } finally {
    fake.set({ llamaCppContext: null });
  }
});

test('llama.cpp: meta.n_ctx of an entry wins over its trained context_length, shared by the --parallel slots', async () => {
  const entry = (args: string[]) => ({
    id: 'qwen4',
    owned_by: 'llamacpp',
    status: { value: 'loaded', args: ['llama-server', '--ctx-size', '131072', ...args] },
    context_length: 1_048_576,
    meta: { n_ctx: 131_072, n_ctx_train: 1_048_576 },
  });
  reset({ models: { data: [entry(['--parallel', '1'])] } });
  assert.equal((await fetchApiModels(target('openai')))[0]?.contextWindow, 131_072);
  reset({ models: { data: [entry(['-np', '4'])] } });
  assert.equal((await fetchApiModels(target('openai')))[0]?.contextWindow, 32_768);
  reset({ models: { data: [entry([])] } });
  assert.equal((await fetchApiModels(target('openai')))[0]?.contextWindow, 131_072);
});
