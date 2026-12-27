// The daemon's half of a session host on its own; the two halves together are in host-restart.test.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import type { DaemonFrame } from '../src/host/protocol.ts';
import type { Engine } from '../src/lib/providers.ts';
import type { ToolResult } from '../src/sessions/browser-tools.ts';
import { RemoteRuntime } from '../src/sessions/remote-runtime.ts';
import type { SessionHost, TurnInput, TurnSink } from '../src/sessions/runtime.ts';
import { primePrompt } from '../src/sessions/transfer.ts';

const SID = 'session-1';

const sessionHost: SessionHost = {
  task() {},
  part() {},
  autoTurn: () => null,
  process() {},
};

function runtime(
  browserTool: () => Promise<ToolResult>,
  engine: Engine = 'claude-code',
  ensure: () => Promise<void> = async () => {},
): { rt: RemoteRuntime; sent: DaemonFrame[] } {
  const sent: DaemonFrame[] = [];
  const rt = new RemoteRuntime({
    links: {
      ensure,
      send(_sid, frame) {
        sent.push(frame);
        return true;
      },
      call: () => Promise.reject(new Error('no host in this test')),
      has: () => true,
    },
    engine: () => engine,
    sessionHost: () => sessionHost,
    env: async () => ({}),
    mcp: async () => [],
    browserTool,
    computerTool: browserTool,
    imageTool: browserTool,
    settle() {},
    resume: () => null,
    interrupted() {},
    tasksRunning: () => false,
    warn() {},
  });
  return { rt, sent };
}

test('a request that is under way when a turn ends is still answered: it may be a background task that asked', async () => {
  let clicked: (result: ToolResult) => void = () => {};
  const { rt, sent } = runtime(() => new Promise((resolve) => (clicked = resolve)));
  rt.request(SID, { t: 'req', id: 7, method: 'browser.tool', params: { name: 'click', args: {} } });
  // let the request reach the browser
  await new Promise((resolve) => setImmediate(resolve));
  rt.event(SID, { t: 'turn.begin', auto: true });
  rt.event(SID, { t: 'turn.end' });
  const result: ToolResult = { content: [{ type: 'text', text: 'clicked' }] };
  clicked(result);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [{ t: 'res', id: 7, ok: true, result }]);

  // the kept answer goes with the next turn: the host has it by then
  rt.event(SID, { t: 'turn.begin', auto: true });
  rt.event(SID, { t: 'turn.end' });
  rt.request(SID, { t: 'req', id: 7, method: 'browser.tool', params: { name: 'click', args: {} } });
  assert.equal(sent.length, 1, 'asked anew, not answered from memory');
});

const sink: TurnSink = {
  delta() {},
  message() {},
  tool() {},
  approval: async () => ({ allow: false }),
  usage() {},
  sdkSession() {},
  rateLimit() {},
  limit() {},
  models() {},
};

function turnInput(history: SessionMessage[]): TurnInput {
  return {
    sid: SID,
    kind: 'code',
    profileId: 'p1',
    model: 'm',
    cwd: null,
    permissionMode: 'ask',
    prompt: 'and now?',
    effort: 'default',
    browser: false,
    additionalDirectories: [],
    sdkSessionId: null,
    configDir: '/nonexistent',
    history,
    env: async () => ({}),
  };
}

test('the history goes to the host without what no engine there reads: a long session still fits in a frame', async () => {
  const at = '2026-01-01T00:00:00.000Z';
  const image = 'A'.repeat(100_000);
  const history: SessionMessage[] = [
    {
      id: '1',
      role: 'user',
      createdAt: at,
      parts: [
        { type: 'image', mediaType: 'image/png', data: image },
        { type: 'text', text: 'look' },
      ],
    },
    {
      id: '2',
      role: 'assistant',
      createdAt: at,
      parts: [
        { type: 'tool_use', toolUseId: 't', name: 'Read', input: { path: 'a' } },
        { type: 'tool_result', toolUseId: 't', content: 'r'.repeat(100_000) },
        { type: 'text', text: 'seen' },
      ],
    },
    { id: '3', role: 'user', createdAt: at, parts: [{ type: 'text', text: 'and now?' }] },
  ];
  const started = async (engine: Engine) => {
    const { rt, sent } = runtime(() => Promise.reject(new Error('no browser')), engine);
    void rt.run(turnInput(history), sink, new AbortController().signal);
    await new Promise((resolve) => setImmediate(resolve));
    const [frame] = sent;
    assert.ok(frame?.t === 'turn.start');
    return frame.input.history;
  };

  // Codex and ACP prime a new thread with it: the prompt they make of it is the same
  const codex = await started('codex');
  assert.ok(JSON.stringify(codex).length < 2000);
  assert.equal(primePrompt(codex, 'and now?'), primePrompt(history, 'and now?'));
  assert.notEqual(primePrompt(history, 'and now?'), 'and now?');
  // Claude Code resumes its own transcript
  assert.deepEqual(await started('claude-code'), []);
});

test('a mode or model change while the host starts goes out with the turn; a Codex turn keeps the mode it began with', async () => {
  for (const engine of ['claude-code', 'acp', 'codex'] as const) {
    let up: () => void = () => {};
    const hostUp = new Promise<void>((resolve) => (up = resolve));
    const { rt, sent } = runtime(
      () => Promise.reject(new Error('no browser')),
      engine,
      () => hostUp,
    );
    void rt.run({ ...turnInput([]), permissionMode: 'bypass' }, sink, new AbortController().signal);
    await rt.configure(SID, { permissionMode: 'ask', model: 'opus' });
    up();
    await new Promise((resolve) => setImmediate(resolve));
    const [frame] = sent;
    assert.ok(frame?.t === 'turn.start');
    const expected = engine === 'codex' ? ['bypass', 'm'] : ['ask', 'opus'];
    assert.deepEqual([frame.input.permissionMode, frame.input.model], expected, engine);
  }
});
