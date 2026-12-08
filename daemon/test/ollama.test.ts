import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import { ProtoErr } from '../src/core/app.ts';
import { Ollama } from '../src/lib/ollama.ts';
import { OllamaChatRuntime } from '../src/sessions/ollama-chat-runtime.ts';
import type { TurnInput, TurnSink } from '../src/sessions/runtime.ts';

let stub: Server;
let ollama: Ollama;
/** What the stub answers to the next streaming request. */
let body = '';
before(async () => {
  stub = createServer((_req, res) => res.end(body));
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  const at = stub.address();
  if (at === null || typeof at === 'string') throw new Error('the stub has no port');
  ollama = new Ollama(`http://127.0.0.1:${at.port}`);
});
after(() => {
  stub.closeAllConnections();
  stub.close();
});

async function all<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of stream) out.push(x);
  return out;
}

test('chat: lines are read field by field, the last one without a newline too', async () => {
  body = `${JSON.stringify({ message: { content: 'Hel' } })}\n${JSON.stringify({ message: { content: 7 } })}\n${JSON.stringify({ message: { content: 'lo' }, done: true, prompt_eval_count: 3, eval_count: 'x' })}`;
  assert.deepEqual(await all(ollama.chat('m', [])), [
    { text: 'Hel', done: false, promptTokens: undefined, outputTokens: undefined },
    { text: '', done: false, promptTokens: undefined, outputTokens: undefined },
    { text: 'lo', done: true, promptTokens: 3, outputTokens: undefined },
  ]);
});

test('a line that is not a JSON object ends the stream with a clear error', async () => {
  for (const bad of ['<html>502 Bad Gateway</html>', '{"status":"pulling', 'null', '[1]']) {
    body = `${JSON.stringify({ status: 'pulling manifest' })}\n${bad}\n${JSON.stringify({ status: 'success' })}\n`;
    const seen: string[] = [];
    await assert.rejects(
      (async () => {
        for await (const p of ollama.pull('m')) seen.push(p.status);
      })(),
      (e) => e instanceof ProtoErr && e.code === 'internal' && /not a JSON object/.test(e.message),
    );
    assert.deepEqual(seen, ['pulling manifest']);
  }
});

test('a chat turn sends the images of a message along with its text', async () => {
  // the stub answers before it has read the request, so the test waits for the body itself
  const asked = new Promise<unknown>((resolve) => {
    stub.once('request', (req) => {
      let sent = '';
      req.on('data', (d) => {
        sent += d;
      });
      req.on('end', () => resolve(JSON.parse(sent)));
    });
  });
  body = `${JSON.stringify({ message: { content: 'A cat.' }, done: true })}\n`;
  const at = '2026-01-01T00:00:00.000Z';
  const history: SessionMessage[] = [
    { id: 'u1', role: 'user', createdAt: at, parts: [{ type: 'text', text: 'hi' }] },
    { id: 'a1', role: 'assistant', createdAt: at, parts: [{ type: 'text', text: 'Hello.' }] },
    { id: 'u2', role: 'user', createdAt: at, parts: [{ type: 'image', mediaType: 'image/png', data: 'aGk=' }] },
  ];
  const said: string[] = [];
  const sink: TurnSink = {
    delta() {},
    tool() {},
    usage() {},
    sdkSession() {},
    rateLimit() {},
    limit() {},
    models() {},
    approval: async () => ({ allow: false }),
    message: (parts) => {
      for (const p of parts) if (p.type === 'text') said.push(p.text);
    },
  };
  const input: TurnInput = {
    sid: 's',
    kind: 'chat',
    profileId: 'local',
    model: 'm',
    cwd: null,
    permissionMode: 'ask',
    prompt: '',
    images: [{ mediaType: 'image/png', data: 'aGk=' }],
    effort: 'default',
    browser: false,
    additionalDirectories: [],
    sdkSessionId: null,
    configDir: '',
    history,
    env: async () => ({}),
  };
  await new OllamaChatRuntime(() => ollama).run(input, sink, new AbortController().signal);
  assert.deepEqual(said, ['A cat.']);
  const sent = await asked;
  assert.deepEqual(typeof sent === 'object' && sent !== null && 'messages' in sent ? sent.messages : sent, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Hello.' },
    { role: 'user', content: '', images: ['aGk='] },
  ]);
});

test('show: the capabilities and the first context_length of model_info', async () => {
  body = JSON.stringify({
    capabilities: ['completion', 'tools', 7],
    model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 262144, 'qwen3.embedding_length': 2048 },
  });
  assert.deepEqual(await ollama.show('qwen3'), { capabilities: ['completion', 'tools'], contextLength: 262144 });
  body = JSON.stringify({ model_info: { 'llama.context_length': 'big' } });
  assert.deepEqual(await ollama.show('old'), {});
});
