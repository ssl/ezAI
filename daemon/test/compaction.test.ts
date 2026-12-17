// Compacting a conversation: ezAI's own chats (API, Ollama) summarise it themselves; Claude Code and Codex are told the settings.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ApiProtocol, MessagePart, SessionMessage } from '../../protocol/index.ts';
import type { ApiTarget } from '../src/lib/api-presets.ts';
import type { ChatChunk, ChatMessage, Ollama } from '../src/lib/ollama.ts';
import { ApiChatRuntime } from '../src/sessions/api-chat-runtime.ts';
import { compactEnv } from '../src/sessions/claude-runtime.ts';
import { codexCompactConfig } from '../src/sessions/codex-runtime.ts';
import { fitTurns, SUMMARY_SYSTEM, sinceCompaction, summaryTurn } from '../src/sessions/compaction.ts';
import { OllamaChatRuntime } from '../src/sessions/ollama-chat-runtime.ts';
import { autoCompactAt, type Compacted, compactCommand, type TurnInput, type TurnSink, type UsageData } from '../src/sessions/runtime.ts';
import { type FakeProvider, startFakeProvider } from './fakes/fake-provider.ts';
import { must, record } from './helpers.ts';

const KEY = 'sk-test-KEYKEYKEYKEYKEY1234';
let fp: FakeProvider;
before(async () => {
  fp = await startFakeProvider({ key: KEY });
});
after(() => fp.close());

const target = (protocol: ApiProtocol): ApiTarget => ({
  protocol,
  baseUrl: protocol === 'anthropic' ? fp.url : `${fp.url}/v1`,
  key: KEY,
  auth: protocol === 'anthropic' ? 'x-api-key' : 'bearer',
  images: true,
  maxTokens: 1234,
});

interface Recorded {
  messages: MessagePart[][];
  usage: UsageData[];
  compacted: Compacted[];
}
function recorder(): { sink: TurnSink; rec: Recorded } {
  const rec: Recorded = { messages: [], usage: [], compacted: [] };
  const sink: TurnSink = {
    delta() {},
    message: (parts) => rec.messages.push(parts),
    usage: (u) => rec.usage.push(u),
    compacted: (c) => rec.compacted.push(c),
    limit() {},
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
const summaryNote = (summary: string): SessionMessage => msg('system', { type: 'compaction', auto: false, summary });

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

async function turn(protocol: ApiProtocol, history: SessionMessage[], o: Partial<TurnInput> = {}) {
  const { sink, rec } = recorder();
  const from = fp.requests.length;
  await new ApiChatRuntime(async () => target(protocol)).run(input(history, o), sink, new AbortController().signal);
  return { rec, requests: fp.requests.slice(from) };
}

/** The system prompt and the turns of a request, as plain text. */
function sent(protocol: ApiProtocol, req: { body: unknown } | undefined): { system: string; turns: Array<[string, string]> } {
  const body = record(must(req, 'request').body, 'body');
  const messages = (body.messages as unknown[]).map((m) => record(m));
  const flat = (c: unknown) =>
    typeof c === 'string'
      ? c
      : (c as Array<Record<string, unknown>>)
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n\n');
  if (protocol === 'anthropic') return { system: String(body.system), turns: messages.map((m) => [String(m.role), flat(m.content)]) };
  return {
    system: String(messages[0]?.content),
    turns: messages.slice(1).map((m) => [String(m.role), flat(m.content)]),
  };
}

test('compactCommand takes /compact with or without what to focus on, and nothing else', () => {
  assert.deepEqual(compactCommand('/compact'), { instructions: '' });
  assert.deepEqual(compactCommand('  /compact keep the API decisions\n and the file names'), {
    instructions: 'keep the API decisions\n and the file names',
  });
  assert.equal(compactCommand('/compactly'), null);
  assert.equal(compactCommand('please /compact'), null);
});

test('autoCompactAt is the share of the window, and nothing when off or the window is unknown', () => {
  assert.equal(autoCompactAt({ auto: true, percent: 80, window: 65_536 }), 52_428);
  assert.equal(autoCompactAt({ auto: false, percent: 80, window: 65_536 }), undefined);
  assert.equal(autoCompactAt({ auto: true, percent: 80 }), undefined);
  assert.equal(autoCompactAt(undefined), undefined);
});

test('sinceCompaction starts after the last summary and drops /compact prompts', () => {
  const history = [
    msg('user', text('old')),
    summaryNote('first summary'),
    msg('user', text('middle')),
    msg('user', text('/compact')),
    summaryNote('second summary'),
    msg('assistant', text('after')),
    msg('user', text('/compact focus')),
  ];
  const { summary, messages } = sinceCompaction(history);
  assert.equal(summary, 'second summary');
  assert.deepEqual(
    messages.map((m) => m.parts),
    [[text('after')]],
  );
  // a compaction note of an engine that keeps its own summary changes nothing about what is sent
  const engine = sinceCompaction([msg('user', text('a')), msg('system', { type: 'compaction', auto: true })]);
  assert.equal(engine.summary, null);
  assert.equal(engine.messages.length, 2);
});

test('fitTurns drops the oldest turns after the first until they fit, and keeps them all without a budget', () => {
  const turns = ['first', 'b', 'c', 'd', 'last'];
  const size = () => 10;
  assert.deepEqual(fitTurns(turns, size, undefined), turns);
  assert.deepEqual(fitTurns(turns, size, 30), ['first', 'd', 'last']);
  assert.deepEqual(fitTurns(turns, size, 1), ['first', 'last']);
});

for (const protocol of ['anthropic', 'openai'] as const) {
  test(`${protocol}: /compact asks the model for a summary of the history and records it, with no reply`, async () => {
    const history = [msg('user', text('plan the trip')), msg('assistant', text('to Ghent')), msg('user', text('/compact the dates'))];
    const { rec, requests } = await turn(protocol, history);
    assert.equal(requests.length, 1);
    const { system, turns } = sent(protocol, requests[0]);
    assert.equal(system, SUMMARY_SYSTEM);
    assert.deepEqual(turns.slice(0, 2), [
      ['user', 'plan the trip'],
      ['assistant', 'to Ghent'],
    ]);
    const ask = must(turns[2], 'the summary request')[1];
    assert.match(ask, /^Summarize the conversation above/);
    assert.match(ask, /The user asked to focus on: the dates$/);
    assert.ok(!JSON.stringify(turns).includes('/compact'), 'the command itself is not sent');
    assert.deepEqual(rec.messages, [], 'a compaction has no reply');
    assert.equal(rec.compacted.length, 1);
    const c = must(rec.compacted[0]);
    assert.equal(c.auto, false);
    assert.match(must(c.summary), /^Echo: Summarize the conversation above/);
    assert.ok((c.tokensBefore ?? 0) > 0);
    assert.equal(rec.usage.length, 1);
  });

  test(`${protocol}: after a compaction the summary stands in for everything before it`, async () => {
    const history = [msg('user', text('long ago')), msg('assistant', text('ancient reply')), summaryNote('S'), msg('user', text('next'))];
    const { requests } = await turn(protocol, history);
    const { turns } = sent(protocol, requests[0]);
    assert.deepEqual(turns, [['user', `${summaryTurn('S')}\n\nnext`]]);
  });

  test(`${protocol}: a reply that passes the threshold is followed by a compaction; below it, or with auto off, none`, async () => {
    // the fake provider reports 18 tokens of context for this turn
    const history = [msg('user', text('hello'))];
    const past = await turn(protocol, history, { compact: { auto: true, percent: 50, window: 20 } });
    assert.equal(past.requests.length, 2);
    assert.equal(sent(protocol, past.requests[1]).system, SUMMARY_SYSTEM);
    assert.deepEqual(
      past.rec.compacted.map((c) => c.auto),
      [true],
    );
    assert.equal(past.rec.messages.length, 1, 'the reply is kept');
    assert.deepEqual(past.rec.usage[0]?.context, { used: 18, window: 20 });

    const below = await turn(protocol, history, { compact: { auto: true, percent: 95, window: 1000 } });
    assert.equal(below.requests.length, 1);
    assert.deepEqual(below.rec.compacted, []);

    const off = await turn(protocol, history, { compact: { auto: false, percent: 50, window: 20 } });
    assert.equal(off.requests.length, 1);
    assert.deepEqual(off.rec.compacted, []);
  });

  test(`${protocol}: a context already past the threshold is compacted before the turn, which then goes on from the summary`, async () => {
    const history = [msg('user', text('earlier')), msg('assistant', text('reply')), msg('user', text('the question'))];
    const { rec, requests } = await turn(protocol, history, { compact: { auto: true, percent: 80, window: 100_000, used: 90_000 } });
    assert.equal(requests.length, 2);
    assert.equal(sent(protocol, requests[0]).system, SUMMARY_SYSTEM);
    const answered = sent(protocol, requests[1]);
    assert.match(answered.system, /^You are a helpful assistant in ezAI/);
    assert.equal(answered.turns.length, 1);
    const [role, body] = must(answered.turns[0]);
    assert.equal(role, 'user');
    assert.ok(body.startsWith('This conversation was compacted'), body);
    assert.ok(body.endsWith('the question'), body);
    assert.ok(!body.includes('\n\nreply'), 'the older messages are not sent');
    assert.equal(rec.compacted.length, 1);
    assert.equal(rec.messages.length, 1);
  });
}

test('an Ollama chat compacts on /compact and then sends the summary in place of the older messages', async () => {
  const calls: ChatMessage[][] = [];
  const ollama = {
    async *chat(_model: string, messages: ChatMessage[]): AsyncGenerator<ChatChunk> {
      calls.push(messages);
      yield { text: 'the summary', done: false };
      yield { text: '', done: true, promptTokens: 7, outputTokens: 2 };
    },
  } as unknown as Ollama;
  const rt = new OllamaChatRuntime(() => ollama);
  const { sink, rec } = recorder();
  const history = [msg('user', text('one')), msg('assistant', text('two')), msg('user', text('/compact'))];
  await rt.run(input(history), sink, new AbortController().signal);
  assert.deepEqual(rec.messages, []);
  assert.deepEqual(rec.compacted, [{ auto: false, summary: 'the summary', tokensBefore: 1 + 1 }]);
  const ask = must(calls[0]);
  assert.deepEqual(ask.slice(0, 3), [
    { role: 'system', content: SUMMARY_SYSTEM },
    { role: 'user', content: 'one' },
    { role: 'assistant', content: 'two' },
  ]);
  assert.match(must(ask[3]).content, /^Summarize the conversation above/);

  await rt.run(input([...history, summaryNote('the summary'), msg('user', text('three'))]), recorder().sink, new AbortController().signal);
  assert.deepEqual(calls[1], [
    { role: 'user', content: summaryTurn('the summary') },
    { role: 'user', content: 'three' },
  ]);
});

test('Codex gets the window and its limit when ezAI knows the window, a limit out of reach when off, else its own default', () => {
  assert.deepEqual(codexCompactConfig({ auto: true, percent: 80, window: 65_536 }), {
    model_context_window: 65_536,
    model_auto_compact_token_limit: 52_428,
  });
  assert.deepEqual(codexCompactConfig({ auto: true, percent: 80 }), {});
  assert.deepEqual(codexCompactConfig({ auto: false, percent: 80 }), { model_auto_compact_token_limit: Number.MAX_SAFE_INTEGER });
});

test('Claude Code is told to compact at the threshold, or not at all, and the window only for another provider', () => {
  assert.deepEqual(compactEnv({ compact: { auto: true, percent: 70, window: 200_000 } }), { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70' });
  assert.deepEqual(compactEnv({ compact: { auto: true, percent: 70, window: 65_536 }, envModel: 'qwen' }), {
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70',
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '65536',
  });
  assert.deepEqual(compactEnv({ compact: { auto: false, percent: 70 } }), { DISABLE_AUTO_COMPACT: '1' });
  assert.deepEqual(compactEnv({}), {});
});
