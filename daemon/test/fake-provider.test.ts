// The stand-in API provider that the API account tests run against.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type FakeProvider, startFakeProvider } from './fakes/fake-provider.ts';

let fp: FakeProvider;
before(async () => {
  fp = await startFakeProvider({ key: 'sk-test-0123456789' });
});
after(() => fp.close());

const post = (path: string, body: unknown, headers: Record<string, string>) =>
  fetch(`${fp.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const dataLines = (text: string) =>
  text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6));

test('models: auth, any base path, pages through after_id, a fixed path and a status', async () => {
  const bad = await fetch(`${fp.url}/v1/models`, { headers: { authorization: 'Bearer wrong-key' } });
  assert.equal(bad.status, 401);
  assert.match(JSON.stringify(await bad.json()), /Incorrect API key provided: wrong-key/);
  fp.set({ models: { data: [{ id: 'm1' }] } });
  const ok = await fetch(`${fp.url}/any/prefix/models`, { headers: { 'x-api-key': 'sk-test-0123456789' } });
  assert.deepEqual(await ok.json(), { data: [{ id: 'm1' }] });
  fp.set({
    models: [
      { data: [{ id: 'a' }], has_more: true, last_id: 'a' },
      { data: [{ id: 'b' }], has_more: false, last_id: 'b' },
    ],
  });
  const auth = { authorization: 'Bearer sk-test-0123456789' };
  assert.deepEqual((await (await fetch(`${fp.url}/v1/models?limit=1000`, { headers: auth })).json()).data, [{ id: 'a' }]);
  assert.deepEqual((await (await fetch(`${fp.url}/v1/models?after_id=a`, { headers: auth })).json()).data, [{ id: 'b' }]);
  fp.set({ modelsPath: '/v1/models' });
  assert.equal((await fetch(`${fp.url}/models`, { headers: auth })).status, 404);
  fp.set({ modelsPath: null, modelsStatus: 500, models: { error: 'down' } });
  assert.equal((await fetch(`${fp.url}/models`, { headers: auth })).status, 500);
  fp.set({ modelsStatus: 200 });
  assert.equal(fp.requests.at(-1)?.headers.authorization, auth.authorization);
});

test('anthropic stream: echo in 3 deltas, usage, thinking, errors by marker', async () => {
  const key = { 'x-api-key': 'sk-test-0123456789' };
  const res = await post(
    '/v1/messages',
    { model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi [think]' }] }] },
    key,
  );
  const events = dataLines(await res.text()).map((d) => JSON.parse(d));
  const deltas = events.filter((e) => e.type === 'content_block_delta');
  assert.equal(deltas.filter((e) => e.delta.type === 'text_delta').length, 3);
  assert.equal(deltas.map((e) => e.delta.text ?? '').join(''), 'Echo: hi [think]');
  assert.ok(deltas.some((e) => e.delta.type === 'thinking_delta'));
  assert.equal(events[0].message.usage.input_tokens, 11);
  assert.equal(events.find((e) => e.type === 'message_delta').usage.output_tokens, 5);
  assert.equal((await post('/v1/messages', { messages: [{ role: 'user', content: '[429]' }] }, key)).status, 429);
  const mid = await (await post('/v1/messages', { messages: [{ role: 'user', content: 'x [midError]' }] }, key)).text();
  assert.match(mid, /event: error\ndata: .*sk-test-0123456789/);
  const img = await post(
    '/v1/messages',
    { messages: [{ role: 'user', content: [{ type: 'image' }, { type: 'text', text: '[image]' }] }] },
    key,
  );
  assert.match(await img.text(), /"text":"ima"[\s\S]*"text":"ges"[\s\S]*"text":": 1"/);
});

test('openai stream: deltas, usage only when asked, the stream_options refusal, [DONE]', async () => {
  const bearer = { authorization: 'Bearer sk-test-0123456789' };
  const messages = [{ role: 'user', content: 'yo' }];
  const lines = dataLines(
    await (await post('/chat/completions', { model: 'm', messages, stream_options: { include_usage: true } }, bearer)).text(),
  );
  assert.equal(lines.at(-1), '[DONE]');
  const chunks = lines.slice(0, -1).map((l) => JSON.parse(l));
  assert.equal(chunks.map((c) => c.choices[0]?.delta.content ?? '').join(''), 'Echo: yo');
  assert.equal(chunks.at(-1).usage.prompt_tokens_details.cached_tokens, 2);
  assert.ok(!(await (await post('/chat/completions', { messages }, bearer)).text()).includes('usage'));
  const refused = await post('/chat/completions', { messages: [{ role: 'user', content: '[nostreamopts]' }], stream_options: {} }, bearer);
  assert.equal(refused.status, 400);
  assert.equal((await post('/chat/completions', { messages }, { 'x-api-key': 'sk-test-0123456789' })).status, 401);
});

test('a hanging stream records that the client went away; redirectTo answers every route with 302', async () => {
  const res = await post(
    '/chat/completions',
    { messages: [{ role: 'user', content: '[hang]' }] },
    { authorization: 'Bearer sk-test-0123456789' },
  );
  const reader = res.body?.getReader();
  await reader?.read();
  const entry = fp.requests.at(-1);
  await reader?.cancel();
  for (let i = 0; i < 50 && !entry?.closed; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(entry?.closed, true);
  fp.set({ redirectTo: 'http://127.0.0.1:9/elsewhere' });
  const r = await fetch(`${fp.url}/v1/models`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), 'http://127.0.0.1:9/elsewhere');
  fp.set({ redirectTo: null });
});
