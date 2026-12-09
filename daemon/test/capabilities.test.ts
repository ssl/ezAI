import assert from 'node:assert/strict';
import test from 'node:test';
import { MIN_CODE_CONTEXT } from '../../protocol/index.ts';
import { kindsOf } from '../src/lib/capabilities.ts';

const ok = (images: boolean) => ({ ok: true, images });

test('subscription accounts: Claude does both, ChatGPT and Google only code', () => {
  assert.deepEqual(kindsOf({ type: 'claude' }, null), { chat: ok(true), code: ok(true) });
  for (const type of ['chatgpt', 'google'] as const)
    assert.deepEqual(kindsOf({ type }, { tools: false, contextWindow: 10 }), {
      chat: { ok: false, reason: 'no_chat_client', images: false },
      code: ok(false),
    });
});

test('ollama: tools and context decide code, vision decides images, unknown facts are allowed', () => {
  const p = { type: 'ollama' } as const;
  assert.deepEqual(kindsOf(p, null), { chat: ok(true), code: ok(true) });
  assert.deepEqual(kindsOf(p, {}), { chat: ok(true), code: ok(true) });
  assert.deepEqual(kindsOf(p, { capabilities: ['completion'], tools: false }), {
    chat: ok(false),
    code: { ok: false, reason: 'no_tools', images: false },
  });
  assert.deepEqual(kindsOf(p, { capabilities: ['completion', 'tools', 'vision'], tools: true, contextWindow: MIN_CODE_CONTEXT }), {
    chat: ok(true),
    code: ok(true),
  });
  assert.deepEqual(kindsOf(p, { tools: true, contextWindow: MIN_CODE_CONTEXT - 1 }).code, {
    ok: false,
    reason: 'context_small',
    images: true,
  });
  // no tools wins over a small window
  assert.equal(kindsOf(p, { tools: false, contextWindow: 1024 }).code.reason, 'no_tools');
});

test('api: preset images by default, model facts first, no images through Codex', () => {
  const anthropic = { type: 'api', preset: 'anthropic', codeProtocol: 'anthropic' } as const;
  const groq = { type: 'api', preset: 'groq', codeProtocol: 'openai' } as const;
  const openai = { type: 'api', preset: 'openai', codeProtocol: 'openai' } as const;
  assert.deepEqual(kindsOf(anthropic, null), { chat: ok(true), code: ok(true) });
  assert.deepEqual(kindsOf(groq, null), { chat: ok(false), code: ok(false) });
  assert.deepEqual(kindsOf(openai, null), { chat: ok(true), code: ok(false) });
  assert.deepEqual(kindsOf(groq, { images: true }), { chat: ok(true), code: ok(false) });
  assert.deepEqual(kindsOf(anthropic, { images: false }), { chat: ok(false), code: ok(false) });
  assert.deepEqual(kindsOf(anthropic, { tools: false }).code, { ok: false, reason: 'no_tools', images: true });
  assert.equal(kindsOf(openai, { contextWindow: MIN_CODE_CONTEXT - 1 }).code.reason, 'context_small');
  assert.equal(kindsOf(openai, { contextWindow: MIN_CODE_CONTEXT }).code.ok, true);
  assert.deepEqual(kindsOf({ type: 'api', preset: 'custom', codeProtocol: 'anthropic' }, null), { chat: ok(false), code: ok(false) });
});

test('api: the account setting on images wins over the model list and the preset', () => {
  const vllm = { type: 'api', preset: 'vllm', codeProtocol: 'openai' } as const;
  const claude = { type: 'api', preset: 'anthropic', codeProtocol: 'anthropic' } as const;
  assert.deepEqual(kindsOf({ ...vllm, images: true }, null), { chat: ok(true), code: ok(false) });
  assert.deepEqual(kindsOf({ ...vllm, images: true }, { images: false }).chat, ok(true));
  assert.deepEqual(kindsOf({ ...claude, images: false }, { images: true }), { chat: ok(false), code: ok(false) });
});

test('api through Codex: no code client for Chat Completions only providers, whatever the model', () => {
  const noCode = { ok: false, reason: 'no_code_client', images: false };
  for (const preset of ['mistral', 'gemini', 'together'] as const)
    assert.deepEqual(kindsOf({ type: 'api', preset, codeProtocol: 'openai' }, { tools: true }).code, noCode, preset);
  assert.deepEqual(kindsOf({ type: 'api', preset: 'custom', codeProtocol: 'openai', wireApi: 'chat' }, { tools: false }).code, noCode);
  assert.deepEqual(kindsOf({ type: 'api', preset: 'custom', codeProtocol: 'openai', wireApi: 'responses' }, null).code, ok(false));
  // a Chat Completions provider that runs code through Claude Code is unaffected
  assert.deepEqual(kindsOf({ type: 'api', preset: 'openrouter', codeProtocol: 'anthropic' }, { images: true }).code, ok(true));
  assert.equal(kindsOf({ type: 'api', preset: 'mistral', codeProtocol: 'openai' }, null).chat.ok, true);
});
