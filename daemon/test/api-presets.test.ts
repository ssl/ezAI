import assert from 'node:assert/strict';
import test from 'node:test';
import { API_PRESET_IDS } from '../../protocol/index.ts';
import {
  API_PRESETS,
  type ApiTarget,
  apiHeaders,
  apiUrl,
  normalizeBaseUrl,
  outputCap,
  presetOf,
  publicPreset,
  redactKey,
  resolveApiSettings,
} from '../src/lib/api-presets.ts';

const badRequest = { code: 'bad_request' };

test('every preset id has one entry with https (or a local server), a code protocol and a code base URL', () => {
  assert.deepEqual(
    API_PRESETS.map((p) => p.id),
    [...API_PRESET_IDS],
  );
  for (const p of API_PRESETS) {
    if (p.id === 'custom') {
      assert.equal(p.baseUrl, '');
      continue;
    }
    assert.match(p.baseUrl, p.local ? /^http:\/\/127\.0\.0\.1:\d+\// : /^https:\/\//, p.id);
    assert.match(p.codeBaseUrl, /^https?:\/\//, p.id);
    assert.equal(p.needsKey, !p.local, p.id);
    assert.equal(p.wireApi !== undefined, p.codeProtocol === 'openai', p.id);
    assert.equal(presetOf(p.id), p);
  }
  assert.deepEqual(
    API_PRESETS.filter((p) => p.codeProtocol === 'anthropic').map((p) => [p.id, p.protocol, p.codeBaseUrl]),
    [
      ['anthropic', 'anthropic', 'https://api.anthropic.com'],
      ['openrouter', 'openai', 'https://openrouter.ai/api'],
      ['deepseek', 'openai', 'https://api.deepseek.com/anthropic'],
    ],
  );
  assert.deepEqual(
    API_PRESETS.filter((p) => p.wireApi === 'chat').map((p) => p.id),
    ['mistral', 'gemini', 'together'],
  );
  const pub = publicPreset(presetOf('anthropic'));
  assert.ok(!('auth' in pub) && !('images' in pub) && !('maxTokens' in pub));
});

test('base URLs: trimmed, no trailing slash, no /v1 for anthropic, http only with a key to a private host', () => {
  assert.equal(normalizeBaseUrl('openai', ' https://api.example.com/v1/ ', true), 'https://api.example.com/v1');
  assert.equal(normalizeBaseUrl('anthropic', 'https://api.example.com/v1/', true), 'https://api.example.com');
  assert.equal(normalizeBaseUrl('anthropic', 'https://openrouter.ai/api', true), 'https://openrouter.ai/api');
  assert.equal(normalizeBaseUrl('openai', 'https://API.Example.com', true), 'https://api.example.com');
  assert.throws(() => normalizeBaseUrl('openai', 'ftp://example.com', false), badRequest);
  assert.throws(() => normalizeBaseUrl('openai', 'not a url', false), badRequest);
  assert.throws(() => normalizeBaseUrl('openai', 'https://user:pw@example.com', false), badRequest);
  assert.throws(() => normalizeBaseUrl('openai', 'https://example.com/v1?x=1', false), badRequest);
  assert.throws(() => normalizeBaseUrl('openai', 'http://example.com/v1', true), badRequest);
  assert.equal(normalizeBaseUrl('openai', 'http://example.com/v1', false), 'http://example.com/v1');
  for (const host of [
    '127.0.0.1:1234',
    'localhost:8000',
    '[::1]:8000',
    '10.0.0.5',
    '172.20.1.1',
    '192.168.1.10',
    '[fd00::1]',
    '100.64.0.1',
    '100.101.102.103',
    '100.127.255.254',
  ])
    assert.equal(normalizeBaseUrl('openai', `http://${host}/v1`, true), `http://${host}/v1`);
  for (const host of ['172.32.0.1', '100.63.255.255', '100.128.0.1', '8.8.8.8', '[2001:db8::1]', 'localhost.example.com'])
    assert.throws(() => normalizeBaseUrl('openai', `http://${host}/v1`, true), badRequest, host);
});

test("a profile copies protocol and endpoints from its preset; custom takes the user's", () => {
  assert.deepEqual(resolveApiSettings({ preset: 'openrouter' }, true), {
    preset: 'openrouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    codeProtocol: 'anthropic',
    codeBaseUrl: 'https://openrouter.ai/api',
  });
  // the protocol of a preset is not the user's to change
  assert.equal(resolveApiSettings({ preset: 'openai', protocol: 'anthropic' }, true).protocol, 'openai');
  // where code and chat share an endpoint, an edited base URL moves both
  assert.deepEqual(resolveApiSettings({ preset: 'lmstudio', baseUrl: 'http://127.0.0.1:4321/v1/' }, false), {
    preset: 'lmstudio',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:4321/v1',
    codeProtocol: 'openai',
    codeBaseUrl: 'http://127.0.0.1:4321/v1',
    wireApi: 'responses',
  });
  assert.deepEqual(resolveApiSettings({ preset: 'custom', protocol: 'anthropic', baseUrl: 'https://llm.example.com/v1' }, true), {
    preset: 'custom',
    protocol: 'anthropic',
    baseUrl: 'https://llm.example.com',
    codeProtocol: 'anthropic',
    codeBaseUrl: 'https://llm.example.com',
  });
  assert.equal(
    resolveApiSettings({ preset: 'custom', protocol: 'openai', baseUrl: 'https://x.example/v1', wireApi: 'chat' }, true).wireApi,
    'chat',
  );
  assert.throws(() => resolveApiSettings({ preset: 'custom', baseUrl: 'https://x.example' }, false), badRequest);
  assert.throws(() => resolveApiSettings({ preset: 'custom', protocol: 'openai' }, false), badRequest);
  assert.throws(() => resolveApiSettings({ preset: 'openai', baseUrl: 'http://example.com/v1' }, true), badRequest);
});

test('URLs and headers per protocol, and no credential without a key', () => {
  const anthropic: ApiTarget = {
    protocol: 'anthropic',
    baseUrl: 'https://a.example',
    key: 'k1',
    auth: 'x-api-key',
    images: true,
    maxTokens: 8192,
  };
  const openai: ApiTarget = { ...anthropic, protocol: 'openai', baseUrl: 'https://o.example/v1', auth: 'bearer' };
  assert.equal(apiUrl(anthropic, 'messages'), 'https://a.example/v1/messages');
  assert.equal(apiUrl(anthropic, 'models'), 'https://a.example/v1/models');
  assert.equal(apiUrl(openai, 'chat/completions'), 'https://o.example/v1/chat/completions');
  assert.equal(apiUrl(openai, 'models'), 'https://o.example/v1/models');
  assert.deepEqual(apiHeaders(anthropic), { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': 'k1' });
  assert.deepEqual(apiHeaders({ ...anthropic, auth: 'bearer' }), {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    authorization: 'Bearer k1',
  });
  assert.deepEqual(apiHeaders(openai), { 'content-type': 'application/json', authorization: 'Bearer k1' });
  assert.deepEqual(apiHeaders({ ...openai, key: null }), { 'content-type': 'application/json' });
  assert.deepEqual(apiHeaders({ ...anthropic, key: null }), { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' });
});

test('redactKey hides the key and any 8+ character piece of it', () => {
  const key = 'sk-or-v1-0123456789abcdef';
  assert.equal(redactKey(`401 Incorrect API key provided: ${key}.`, key), '401 Incorrect API key provided: ….');
  assert.equal(redactKey('key sk-or-v1-0123**** and 456789abcdef end', key), 'key …**** and … end');
  assert.equal(redactKey('short sk-or-v stays', key), 'short sk-or-v stays');
  assert.equal(redactKey('a 1234567 b', '1234567'), 'a … b');
  assert.equal(redactKey('nothing', null), 'nothing');
});

test('max_tokens: the output limit the model reports, at most 64000, else the preset default', () => {
  assert.equal(outputCap(undefined, 8192), 8192);
  assert.equal(outputCap(0, 8192), 8192);
  assert.equal(outputCap(4096, 8192), 4096);
  assert.equal(outputCap(32_000, 8192), 32_000);
  assert.equal(outputCap(128_000, 8192), 64_000);
});
