import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { bothKinds, loadTranslations, profile, session } from './helpers.js';

const { hasEffort, keepsConversation, kindsFor, metered, sameBackend } = await import('../../web/core/accounts-data.js');
const { pickKind, reasonText, startKind } = await import('../../web/core/session-kind.js');
const { createSessionData } = await import('../../web/components/session/session-data.js');
before(() => loadTranslations('en'));

/** @type {Record<SessionKind, KindAvailability>} */
const codeOnly = { chat: { ok: false, reason: 'no_chat_client', images: false }, code: { ok: true, images: false } };
/** @type {Record<SessionKind, KindAvailability>} */
const noTools = { chat: { ok: true, images: false }, code: { ok: false, reason: 'no_tools', images: false } };
/**
 * @param {Partial<ModelOption>} [o]
 * @returns {ModelOption}
 */
const model = (o = {}) => ({ id: 'm', label: 'm', profileType: 'api', ...o });
/**
 * @param {string} id
 * @param {Partial<import('../../protocol/index.ts').ApiSettings>} [api]
 * @returns {Profile}
 */
const apiProfile = (id, api = {}) =>
  profile({
    id,
    type: 'api',
    api: {
      preset: 'openrouter',
      protocol: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      codeProtocol: 'anthropic',
      codeBaseUrl: 'https://openrouter.ai/api',
      models: [],
      keyStored: true,
      ...api,
    },
  });

test('the wanted kind is kept when the account and model can run it', () => {
  assert.deepEqual(pickKind(profile(), null, 'chat'), { kind: 'chat', note: '' });
  assert.deepEqual(pickKind(profile(), null, 'code'), { kind: 'code', note: '' });
});

test('ChatGPT has no chat: code is used, and the note says why', () => {
  const r = pickKind(profile({ type: 'chatgpt', kinds: codeOnly }), null, 'chat');
  assert.equal(r.kind, 'code');
  assert.equal(r.note, 'ChatGPT has no chat without tools; use Code');
});

test('a model without tools turns code into chat; a model with tools turns it back', () => {
  const p = apiProfile('router');
  assert.deepEqual(pickKind(p, model({ kinds: noTools }), 'code'), { kind: 'chat', note: "This model can't use tools" });
  assert.deepEqual(pickKind(p, model({ kinds: bothKinds() }), 'code'), { kind: 'code', note: '' });
});

test('a small context window names both sizes', () => {
  /** @type {Record<SessionKind, KindAvailability>} */
  const small = { chat: { ok: true, images: false }, code: { ok: false, reason: 'context_small', images: false } };
  const m = model({ kinds: small, contextWindow: 8192 });
  assert.equal(pickKind(apiProfile('r'), m, 'code').note, 'Context window too small for code: 8,192 of 32,768 tokens');
  assert.equal(reasonText(undefined, null), '');
});

test('a new session starts with the kind used last on that account, else code when it can', () => {
  assert.equal(startKind(profile(), 'chat'), 'chat');
  assert.equal(startKind(profile(), undefined), 'code');
  assert.equal(startKind(profile({ kinds: { ...noTools } }), undefined), 'chat');
});

test('a daemon without kinds: chat on Ollama only', () => {
  const { kinds: _k, ...old } = profile();
  assert.equal(kindsFor(old).chat.ok, false);
  assert.equal(kindsFor({ ...old, type: 'ollama' }).chat.ok, true);
  assert.equal(kindsFor(old).code.ok, true);
});

test('API accounts and Ollama have no subscription meter', () => {
  assert.equal(metered(profile()), true);
  assert.equal(metered(profile({ type: 'ollama' })), false);
  assert.equal(metered(apiProfile('r')), false);
});

test('effort is offered for Claude, ChatGPT and the Anthropic and OpenAI APIs only', () => {
  assert.equal(hasEffort(profile()), true);
  assert.equal(hasEffort(profile({ type: 'google' })), false);
  assert.equal(hasEffort(apiProfile('r')), false);
  assert.equal(hasEffort(apiProfile('a', { preset: 'anthropic' })), true);
  assert.equal(hasEffort(apiProfile('o', { preset: 'openai' })), true);
});

test('a transfer keeps the conversation only on the same Claude Code backend', () => {
  const claude = profile();
  const ollama = profile({ id: 'local', type: 'ollama' });
  const router = apiProfile('router');
  const router2 = apiProfile('router2');
  const openai = apiProfile('oa', { preset: 'openai', codeProtocol: 'openai', codeBaseUrl: 'https://api.openai.com/v1' });
  assert.equal(sameBackend(claude, ollama), true);
  assert.equal(sameBackend(claude, router), false);
  assert.equal(sameBackend(router, router2), true);
  assert.equal(keepsConversation(claude, ollama, 'code'), true);
  assert.equal(keepsConversation(claude, router, 'code'), false);
  assert.equal(keepsConversation(router, router2, 'code'), true);
  assert.equal(keepsConversation(openai, openai, 'code'), false, 'Codex carries the history as text');
  assert.equal(keepsConversation(claude, profile({ id: 'two' }), 'chat'), true);
  assert.equal(keepsConversation(router, router2, 'chat'), false);
});

test('a session moves only to accounts that run its kind', () => {
  const chatgpt = profile({ id: 'gpt', type: 'chatgpt', kinds: codeOnly });
  const data = createSessionData(() => [profile(), chatgpt, apiProfile('router')]);
  data.setSession(session({ kind: 'chat' }));
  assert.deepEqual(
    data.transferTargets().map((p) => p.id),
    ['router'],
  );
  assert.deepEqual(
    data.otherUsable().map((p) => p.id),
    ['gpt', 'router'],
    'a handover may start the other kind',
  );
});
