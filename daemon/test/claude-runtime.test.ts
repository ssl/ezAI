// ClaudeRuntime's process bookkeeping, driven through a stand-in for the SDK's query().

import assert from 'node:assert/strict';
import test from 'node:test';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeRuntime, type QueryFn } from '../src/sessions/claude-runtime.ts';
import type { SessionHost, TurnInput, TurnSink } from '../src/sessions/runtime.ts';

const host: SessionHost = { task() {}, part() {}, autoTurn: () => null, process() {} };
const sink: TurnSink = {
  delta() {},
  message() {},
  tool() {},
  usage() {},
  sdkSession() {},
  rateLimit() {},
  models() {},
  limit() {},
  approval: async () => ({ allow: false }),
};
function input(over: Partial<TurnInput> = {}): TurnInput {
  return {
    sid: 's1',
    kind: 'code',
    profileId: 'a',
    model: 'sonnet',
    cwd: null,
    permissionMode: 'ask',
    prompt: 'hi',
    effort: 'default',
    browser: false,
    additionalDirectories: [],
    sdkSessionId: null,
    configDir: '/nonexistent',
    history: [],
    env: async () => ({}),
    host,
    ...over,
  };
}

/** A query() that answers every prompt with a result (only the fields the runtime reads) and ends when the prompts do. */
function fakeSdk(setModel: () => Promise<void> = async () => {}): () => Promise<QueryFn> {
  return async () =>
    ({ prompt }) => {
      async function* stream(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of prompt) yield { type: 'result', subtype: 'success', is_error: false, result: 'ok' } as SDKMessage;
      }
      return Object.assign(stream(), {
        interrupt: async () => undefined,
        setModel,
        setPermissionMode: async () => undefined,
        stopTask: async () => {},
        close() {},
        rewindFiles: async () => ({ canRewind: false }),
        mcpServerStatus: async () => [],
        supportedCommands: async () => [],
        toggleMcpServer: async () => {},
      });
    };
}

/** Fails instead of waiting forever on a run that never settles. */
function soon<T>(run: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the run did not settle')), 2000);
  });
  return Promise.race([run, late]).finally(() => clearTimeout(timer));
}

test('a start that fails leaves no process behind: the next message fails the same way instead of hanging', async () => {
  let loaded = 0;
  const rt = new ClaudeRuntime(async () => {
    loaded++;
    return fakeSdk()();
  });
  const noToken = input({ env: () => Promise.reject(new Error('no token stored')) });
  await assert.rejects(rt.run(noToken, sink, new AbortController().signal), /no token stored/);
  const stop = new AbortController();
  await assert.rejects(soon(rt.run(noToken, sink, stop.signal)), /no token stored/);
  stop.abort(); // Stop after the failure reaches no half-started process
  assert.equal(loaded, 0);
  // and once the account works, the session starts normally
  await soon(rt.run(input(), sink, new AbortController().signal));
  rt.closeAll();
});

test('a process that ends while it is being configured fails the turn instead of leaving it waiting', async () => {
  let switching: () => void = () => {};
  const asked = new Promise<void>((resolve) => {
    switching = resolve;
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const rt = new ClaudeRuntime(
    fakeSdk(async () => {
      switching();
      await gate;
    }),
  );
  await soon(rt.run(input(), sink, new AbortController().signal));
  const second = rt.run(input({ model: 'opus' }), sink, new AbortController().signal);
  await asked;
  rt.close('s1');
  release();
  await assert.rejects(soon(second), /no longer running/);
});

test('a stop that arrives while the process starts keeps the prompt from reaching Claude Code', async () => {
  let prompts = 0;
  const base = fakeSdk();
  const rt = new ClaudeRuntime(async () => {
    const query = await base();
    return (params) => {
      const counted = (async function* () {
        for await (const m of params.prompt) {
          prompts++;
          yield m;
        }
      })();
      return query({ ...params, prompt: counted });
    };
  });
  const stop = new AbortController();
  const starting = input({
    env: async () => {
      stop.abort();
      return {};
    },
  });
  await soon(rt.run(starting, sink, stop.signal));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prompts, 0);
  // the process that came up is used for the next message
  await soon(rt.run(input(), sink, new AbortController().signal));
  assert.equal(prompts, 1);
  rt.closeAll();
});

test('a sink that throws at the result fails the turn instead of leaving it waiting', async () => {
  const rt = new ClaudeRuntime(fakeSdk());
  const broken: TurnSink = {
    ...sink,
    usage: () => {
      throw new Error('could not store usage');
    },
  };
  await assert.rejects(soon(rt.run(input({ host: undefined }), broken, new AbortController().signal)), /could not store usage/);
});

test("allowing for the session never hands the SDK's suggested permission updates back", async () => {
  let answer: unknown;
  const rt = new ClaudeRuntime(async () => ({ prompt, options }) => {
    async function* stream(): AsyncGenerator<SDKMessage, void> {
      for await (const _ of prompt) {
        answer = await options.canUseTool?.(
          'Bash',
          { command: 'git status' },
          {
            signal: new AbortController().signal,
            toolUseID: 't1',
            requestId: 'r1',
            suggestions: [
              { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'git:*' }] },
              { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
            ],
          },
        );
        yield { type: 'result', subtype: 'success', is_error: false, result: 'ok' } as SDKMessage;
      }
    }
    return Object.assign(stream(), {
      interrupt: async () => undefined,
      setModel: async () => {},
      setPermissionMode: async () => undefined,
      stopTask: async () => {},
      close() {},
      rewindFiles: async () => ({ canRewind: false }),
      mcpServerStatus: async () => [],
      supportedCommands: async () => [],
      toggleMcpServer: async () => {},
    });
  });
  const asked: unknown[] = [];
  const allowing: TurnSink = {
    ...sink,
    approval: async (req) => {
      asked.push(req.suggestions);
      return { allow: true, remember: 'session' };
    },
  };
  await soon(rt.run(input({ host: undefined }), allowing, new AbortController().signal));
  assert.equal(asked.length, 1);
  assert.deepEqual(answer, { behavior: 'allow', updatedInput: { command: 'git status' } });
});

test('a mode or model change while the process starts holds for the first turn', async () => {
  for (const host of [undefined, { task() {}, part() {}, autoTurn: () => null, process() {} }]) {
    let launched: Options | undefined;
    const switched: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = fakeSdk();
    const rt = new ClaudeRuntime(async () => {
      await gate;
      const query = await base();
      return (params) => {
        launched = params.options;
        const q = query(params);
        return Object.assign(q, {
          setPermissionMode: async (mode: string) => {
            switched.push(mode);
          },
          setModel: async (model?: string) => {
            switched.push(`model ${model}`);
          },
        });
      };
    });
    const run = rt.run(input({ permissionMode: 'bypass', host }), sink, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 20));
    await rt.configure('s1', { permissionMode: 'ask', model: 'opus' });
    release();
    await soon(run);
    assert.equal(launched?.permissionMode, 'bypassPermissions');
    assert.deepEqual(switched, ['model opus', 'default'], host ? 'kept process' : 'one-off process');
    rt.closeAll();
  }
});
