// The direct chat client of api profiles, against the fake provider, on both protocols.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ApiProtocol, MessagePart, SessionMessage } from '../../protocol/index.ts';
import type { ApiTarget } from '../src/lib/api-presets.ts';
import type { ChatChunk, Ollama } from '../src/lib/ollama.ts';
import { ApiChatRuntime } from '../src/sessions/api-chat-runtime.ts';
import { OllamaChatRuntime } from '../src/sessions/ollama-chat-runtime.ts';
import type { TurnInput, TurnSink, UsageData } from '../src/sessions/runtime.ts';
import { FAKE_USAGE, type FakeProvider, startFakeProvider } from './fakes/fake-provider.ts';
import { must, record, within } from './helpers.ts';

const KEY = 'sk-test-KEYKEYKEYKEYKEY1234';
let fp: FakeProvider;
before(async () => {
  fp = await startFakeProvider({ key: KEY });
});
after(() => fp.close());

const target = (protocol: ApiProtocol, o: Partial<ApiTarget> = {}): ApiTarget => ({
  protocol,
  baseUrl: protocol === 'anthropic' ? fp.url : `${fp.url}/v1`,
  key: KEY,
  auth: protocol === 'anthropic' ? 'x-api-key' : 'bearer',
  images: true,
  maxTokens: 1234,
  ...o,
});

interface Recorded {
  deltas: Array<{ id: string; part: string; text: string }>;
  messages: Array<{ parts: MessagePart[]; model?: string; id?: string }>;
  usage: UsageData[];
  limits: string[];
  cutOffs: number;
}
function recorder(): { sink: TurnSink; rec: Recorded } {
  const rec: Recorded = { deltas: [], messages: [], usage: [], limits: [], cutOffs: 0 };
  const sink: TurnSink = {
    delta: (id, part, text) => rec.deltas.push({ id, part, text }),
    message: (parts, model, id) => rec.messages.push({ parts, ...(model ? { model } : {}), ...(id ? { id } : {}) }),
    usage: (u) => rec.usage.push(u),
    limit: (m) => rec.limits.push(m),
    cutOff: () => rec.cutOffs++,
    tool() {},
    approval: async () => ({ allow: false }),
    sdkSession() {},
    rateLimit() {},
    models() {},
  };
  return { sink, rec };
}

let n = 0;
const msg = (role: SessionMessage['role'], ...parts: MessagePart[]): SessionMessage => ({
  id: `m${++n}`,
  role,
  parts,
  createdAt: new Date().toISOString(),
});
const text = (t: string): MessagePart => ({ type: 'text', text: t });

function input(history: SessionMessage[], o: Partial<TurnInput> = {}): TurnInput {
  const last = history.at(-1);
  const prompt = last?.role === 'user' ? last.parts.map((p) => (p.type === 'text' ? p.text : '')).join('') : '';
  return {
    sid: 's1',
    kind: 'chat',
    profileId: 'p',
    model: 'model-x',
    cwd: null,
    permissionMode: 'ask',
    prompt,
    sdkSessionId: null,
    configDir: '/nonexistent',
    effort: 'default',
    browser: false,
    additionalDirectories: [],
    history,
    env: async () => ({}),
    ...o,
  };
}

async function turn(t: ApiTarget, history: SessionMessage[], signal = new AbortController().signal) {
  const { sink, rec } = recorder();
  const seen: Array<[string, string]> = [];
  const rt = new ApiChatRuntime(async (profileId, model) => {
    seen.push([profileId, model]);
    return t;
  });
  const from = fp.requests.length;
  await rt.run(input(history), sink, signal);
  assert.deepEqual(seen, [['p', 'model-x']]);
  return { rec, requests: fp.requests.slice(from) };
}

const bodyOf = (r: { body: unknown } | undefined) => record(must(r, 'request').body, 'body');

for (const protocol of ['anthropic', 'openai'] as const) {
  test(`${protocol}: streams deltas, then one message and the usage`, async () => {
    const { rec, requests } = await turn(target(protocol), [msg('user', text('hello there friend'))]);
    assert.ok(rec.deltas.length >= 3);
    assert.equal(rec.deltas.map((d) => d.text).join(''), 'Echo: hello there friend');
    assert.equal(new Set(rec.deltas.map((d) => d.id)).size, 1);
    assert.deepEqual(rec.messages, [{ parts: [text('Echo: hello there friend')], model: 'model-x', id: rec.deltas[0]?.id }]);
    const expected =
      protocol === 'anthropic'
        ? { inputTokens: 11, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 5 }
        : { inputTokens: 13 - 2, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: FAKE_USAGE.openai.completion_tokens };
    assert.deepEqual(rec.usage, [expected]);
    const req = must(requests[0]);
    assert.equal(req.path, protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions');
    const body = bodyOf(req);
    assert.equal(body.stream, true);
    assert.equal(body.model, 'model-x');
    if (protocol === 'anthropic') {
      assert.equal(body.max_tokens, 1234);
      assert.match(
        String(body.system),
        /^You are a helpful assistant in ezAI, a chat app\. Answer in Markdown\. Today is \d{4}-\d\d-\d\d\.$/,
      );
      assert.equal(req.headers['x-api-key'], KEY);
    } else {
      assert.equal(body.max_tokens, undefined);
      assert.deepEqual(body.stream_options, { include_usage: true });
      const first = record((body.messages as unknown[])[0]);
      assert.equal(first.role, 'system');
      assert.match(String(first.content), /^You are a helpful assistant in ezAI/);
      assert.equal(req.headers.authorization, `Bearer ${KEY}`);
    }
  });

  test(`${protocol}: the history becomes alternating turns without notes, thinking or tool blocks`, async () => {
    const history = [
      msg('assistant', text('a greeting nobody asked for')),
      msg('user', text('first')),
      msg('system', text('↪ A → B')),
      msg('user', text('second')),
      msg(
        'assistant',
        { type: 'thinking', text: 'secret thoughts' },
        text('answer'),
        { type: 'tool_use', toolUseId: 't1', name: 'Read', input: { file_path: '/x' } },
        { type: 'tool_result', toolUseId: 't1', content: 'file body' },
      ),
      msg('assistant'),
      msg('user', text('third')),
    ];
    const { requests } = await turn(target(protocol), history);
    const messages = (bodyOf(requests[0]).messages as unknown[]).map((m) => record(m));
    const turns = protocol === 'openai' ? messages.slice(1) : messages;
    const flat = (c: unknown) =>
      typeof c === 'string'
        ? c
        : (c as Array<Record<string, unknown>>)
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('');
    assert.deepEqual(
      turns.map((m) => [m.role, flat(m.content)]),
      [
        ['user', 'first\n\nsecond'],
        ['assistant', 'answer\n\n[tool Read: {"file_path":"/x"}]\n\n[result: file body]'],
        ['user', 'third'],
      ],
    );
    assert.ok(!JSON.stringify(turns).includes('secret thoughts'));
  });

  test(`${protocol}: images go as native blocks to a model that takes them, else as [image]`, async () => {
    const img: MessagePart = { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' };
    const history = [msg('user', img, text('what is this [image]'))];
    const native = await turn(target(protocol), history);
    assert.equal(native.rec.messages[0]?.parts[0]?.type === 'text' && native.rec.messages[0].parts[0].text, 'images: 1');
    const content = record((bodyOf(native.requests[0]).messages as unknown[]).at(-1)).content as Array<Record<string, unknown>>;
    if (protocol === 'anthropic')
      assert.deepEqual(content, [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        { type: 'text', text: 'what is this [image]' },
      ]);
    else
      assert.deepEqual(content, [
        { type: 'text', text: 'what is this [image]' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
      ]);
    const textOnly = await turn(target(protocol, { images: false }), history);
    const last = record((bodyOf(textOnly.requests[0]).messages as unknown[]).at(-1));
    assert.ok(!JSON.stringify(last).includes('aGVsbG8='));
    assert.ok(JSON.stringify(last).includes('[image]\\n\\nwhat is this [image]'));
  });

  test(`${protocol}: thinking streams as thinking and is kept before the text`, async () => {
    const { rec } = await turn(target(protocol), [msg('user', text('hmm [think]'))]);
    assert.equal(
      rec.deltas
        .filter((d) => d.part === 'thinking')
        .map((d) => d.text)
        .join(''),
      'Thinking it over.',
    );
    assert.deepEqual(rec.messages[0]?.parts, [{ type: 'thinking', text: 'Thinking it over.' }, text('Echo: hmm [think]')]);
  });

  test(`${protocol}: a stop ends the request at once and keeps what was shown`, async () => {
    const ctl = new AbortController();
    const { sink, rec } = recorder();
    const rt = new ApiChatRuntime(async () => target(protocol));
    const from = fp.requests.length;
    const run = rt.run(input([msg('user', text('wait for it [hang]'))]), sink, ctl.signal);
    while (!rec.deltas.length) await new Promise((r) => setTimeout(r, 10));
    ctl.abort();
    // a stop that is not seen hangs until TURN_TIMEOUT_MS; 1 s was too tight for a loaded CI runner
    await within(run, 5000, 'the stopped turn');
    assert.deepEqual(rec.messages, [{ parts: [text(rec.deltas.map((d) => d.text).join(''))], model: 'model-x', id: rec.deltas[0]?.id }]);
    assert.deepEqual(rec.usage, []);
    const req = must(fp.requests[from]);
    for (let i = 0; i < 50 && !req.closed; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(req.closed, true, 'the provider saw the connection close');
  });

  for (const marker of ['429', '402', 'credit']) {
    test(`${protocol}: [${marker}] ends the turn as a limit`, async () => {
      const { rec } = await turn(target(protocol), [msg('user', text(`go [${marker}]`))]);
      assert.equal(rec.limits.length, 1);
      assert.deepEqual([rec.messages, rec.usage], [[], []]);
    });
  }

  test(`${protocol}: a limit message that echoes the key has it taken out`, async () => {
    const { rec } = await turn(target(protocol), [msg('user', text('go [429key]'))]);
    assert.equal(rec.limits.length, 1);
    assert.match(rec.limits[0] ?? '', /^429 Rate limit reached for key/);
    assert.ok(!rec.limits[0]?.includes(KEY.slice(4, 16)));
  });

  test(`${protocol}: a reply cut off at the output limit says so, a whole one does not`, async () => {
    const cut = await turn(target(protocol), [msg('user', text('tell me everything [long]'))]);
    assert.equal(cut.rec.cutOffs, 1);
    assert.equal(cut.rec.messages.length, 1);
    assert.equal(cut.rec.usage.length, 1);
    const whole = await turn(target(protocol), [msg('user', text('tell me a little'))]);
    assert.equal(whole.rec.cutOffs, 0);
  });

  test(`${protocol}: a redirect is refused, so the key never reaches the other host`, async () => {
    const elsewhere = await startFakeProvider();
    fp.set({ redirectTo: `${elsewhere.url}/v1/${protocol === 'anthropic' ? 'messages' : 'chat/completions'}` });
    try {
      const { sink, rec } = recorder();
      const rt = new ApiChatRuntime(async () => target(protocol));
      await assert.rejects(rt.run(input([msg('user', text('hi'))]), sink, new AbortController().signal), { code: 'unavailable' });
      assert.deepEqual(elsewhere.requests, []);
      assert.deepEqual([rec.messages, rec.usage], [[], []]);
    } finally {
      fp.set({ redirectTo: null });
      await elsewhere.close();
    }
  });

  test(`${protocol}: an error mid-stream rejects, with the key taken out`, async () => {
    const { sink, rec } = recorder();
    const rt = new ApiChatRuntime(async () => target(protocol));
    await assert.rejects(rt.run(input([msg('user', text('go [midError]'))]), sink, new AbortController().signal), (e: Error) => {
      assert.match(e.message, /upstream failed while serving key/);
      assert.ok(!e.message.includes(KEY));
      assert.ok(!e.message.includes(KEY.slice(4, 16)));
      return true;
    });
    assert.equal(rec.messages.length, 1, 'the text shown before the error is kept');
  });

  test(`${protocol}: an unknown model is bad_request, a provider that is down unavailable, neither internal`, async () => {
    for (const [marker, code] of [
      ['404', 'bad_request'],
      ['503', 'unavailable'],
    ] as const) {
      const { sink } = recorder();
      const rt = new ApiChatRuntime(async () => target(protocol));
      await assert.rejects(
        rt.run(input([msg('user', text(`go [${marker}]`))]), sink, new AbortController().signal),
        (e: Error & { code?: string }) => {
          assert.equal(e.code, code, marker);
          assert.match(e.message, new RegExp(`^${marker} `));
          return true;
        },
      );
    }
  });

  test(`${protocol}: a wrong key is refused as unavailable, without the key in the message`, async () => {
    const wrong = 'sk-wrong-WRONGWRONGWRONG';
    const { sink } = recorder();
    const rt = new ApiChatRuntime(async () => target(protocol, { key: wrong }));
    await assert.rejects(rt.run(input([msg('user', text('hi'))]), sink, new AbortController().signal), (e: Error & { code?: string }) => {
      assert.equal(e.code, 'unavailable');
      assert.match(e.message, /^401 Incorrect API key provided/);
      assert.ok(!e.message.includes(wrong));
      return true;
    });
  });
}

test('openai: a server that refuses stream_options gets the request again without it', async () => {
  const { rec, requests } = await turn(target('openai'), [msg('user', text('old server [nostreamopts]'))]);
  assert.equal(requests.length, 2);
  assert.ok(bodyOf(requests[0]).stream_options);
  assert.equal(bodyOf(requests[1]).stream_options, undefined);
  assert.equal(rec.messages.length, 1);
  assert.deepEqual(rec.usage, [{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }]);
});

test('openai: thinking switched off asks the chat template for none, otherwise nothing is added', async () => {
  const off = await turn(target('openai', { thinking: false }), [msg('user', text('hi'))]);
  assert.deepEqual(bodyOf(off.requests[0]).chat_template_kwargs, { enable_thinking: false });
  const on = await turn(target('openai'), [msg('user', text('hi'))]);
  assert.equal(bodyOf(on.requests[0]).chat_template_kwargs, undefined);
  const anthropic = await turn(target('anthropic', { thinking: false }), [msg('user', text('hi'))]);
  assert.equal(bodyOf(anthropic.requests[0]).chat_template_kwargs, undefined);
});

test('a continued turn without a new user message still ends with the prompt', async () => {
  const { sink } = recorder();
  const rt = new ApiChatRuntime(async () => target('anthropic'));
  const from = fp.requests.length;
  await rt.run(
    { ...input([msg('user', text('q')), msg('assistant', text('half an answer'))]), prompt: 'Continue where you left off.' },
    sink,
    new AbortController().signal,
  );
  const messages = (bodyOf(fp.requests[from]).messages as unknown[]).map((m) => record(m));
  assert.deepEqual(messages.at(-1), { role: 'user', content: [{ type: 'text', text: 'Continue where you left off.' }] });
});

test('Ollama chat: a stop keeps what was shown', async () => {
  const ctl = new AbortController();
  const ollama = {
    async *chat(): AsyncGenerator<ChatChunk> {
      yield { text: 'Half ', done: false };
      yield { text: 'an answer', done: false };
      ctl.abort();
      throw new DOMException('This operation was aborted', 'AbortError');
    },
  } as unknown as Ollama;
  const { sink, rec } = recorder();
  await new OllamaChatRuntime(() => ollama).run(input([msg('user', text('hi'))]), sink, ctl.signal);
  assert.deepEqual(
    rec.messages.map((m) => m.parts),
    [[text('Half an answer')]],
  );
  assert.deepEqual(rec.usage, []);
});

const MEMORY = 'Memory from ezAI (set by the user):\n\n## Commits\nShort messages.';

for (const protocol of ['anthropic', 'openai'] as const) {
  test(`${protocol}: the memory goes after the chat's system prompt`, async () => {
    const { sink } = recorder();
    const from = fp.requests.length;
    await new ApiChatRuntime(async () => target(protocol)).run(
      input([msg('user', text('hi'))], { memory: MEMORY }),
      sink,
      new AbortController().signal,
    );
    const body = bodyOf(fp.requests[from]);
    const system =
      protocol === 'anthropic' ? String(body.system) : String(record((body.messages as unknown[])[0], 'system message').content);
    assert.match(system, /^You are a helpful assistant in ezAI/);
    assert.ok(system.endsWith(`\n\n${MEMORY}`), system);
  });
}

test('Ollama chat: the memory is the first message, as the system prompt', async () => {
  const sent: unknown[][] = [];
  const ollama = {
    async *chat(_model: string, messages: unknown[]): AsyncGenerator<ChatChunk> {
      sent.push(messages);
      yield { text: 'ok', done: true };
    },
  } as unknown as Ollama;
  const { sink } = recorder();
  await new OllamaChatRuntime(() => ollama).run(input([msg('user', text('hi'))], { memory: MEMORY }), sink, new AbortController().signal);
  await new OllamaChatRuntime(() => ollama).run(input([msg('user', text('hi'))]), sink, new AbortController().signal);
  assert.deepEqual(sent, [
    [
      { role: 'system', content: MEMORY },
      { role: 'user', content: 'hi' },
    ],
    [{ role: 'user', content: 'hi' }],
  ]);
});
