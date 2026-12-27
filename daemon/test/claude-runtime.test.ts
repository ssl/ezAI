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
        applyFlagSettings: async () => {},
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
            matchedAskRule: { source: 'userSettings', toolName: 'Bash' },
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
      applyFlagSettings: async () => {},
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
      assert.equal(req.askRule, true, 'a rule of the user is passed on');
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

test('a chat runs Claude Code with no tools, settings, MCP or skills, and resumes its own session', async () => {
  const { mkdtempSync, rmSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'ezai-chat-'));
  const prevHome = process.env.EZAI_HOME;
  process.env.EZAI_HOME = home;
  const seen: Options[] = [];
  const modes: string[] = [];
  const rt = new ClaudeRuntime(async () => ({ prompt, options }) => {
    seen.push(options);
    async function* stream(): AsyncGenerator<SDKMessage, void> {
      for await (const _ of prompt)
        yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'sdk-chat-1' } as SDKMessage;
    }
    return Object.assign(stream(), {
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async (m: string) => {
        modes.push(m);
        return undefined;
      },
      applyFlagSettings: async () => {},
      stopTask: async () => {},
      close() {},
      rewindFiles: async () => ({ canRewind: false }),
      mcpServerStatus: async () => [],
      supportedCommands: async () => [],
      toggleMcpServer: async () => {},
    });
  });
  const ids: string[] = [];
  const chatSink: TurnSink = { ...sink, sdkSession: (id) => ids.push(id) };
  try {
    const chat = input({ kind: 'chat', permissionMode: 'bypass', browser: true, effort: 'high', additionalDirectories: ['/tmp'] });
    await soon(rt.run(chat, chatSink, new AbortController().signal));
    const o = seen[0];
    assert.ok(o);
    assert.deepEqual(o.tools, []);
    assert.deepEqual(o.settingSources, []);
    assert.deepEqual(o.mcpServers, {});
    assert.equal(o.strictMcpConfig, true);
    assert.deepEqual(o.skills, []);
    const system = o.systemPrompt;
    assert.ok(system && typeof system === 'object' && !Array.isArray(system) && system.type === 'custom');
    assert.match(String(system.prompt), /^You are a helpful assistant in ezAI/);
    assert.equal(system.snapshot, false, 'a resumed chat must get a changed memory');
    assert.equal(o.permissionMode, 'default');
    assert.equal(o.cwd, join(home, 'chat'));
    assert.equal(statSync(join(home, 'chat')).mode & 0o777, 0o700);
    for (const k of ['enableFileCheckpointing', 'allowDangerouslySkipPermissions', 'effort', 'additionalDirectories', 'resume'] as const)
      assert.equal(o[k], undefined, k);
    const decision = await o.canUseTool?.('Bash', { command: 'ls' }, {
      signal: new AbortController().signal,
      toolUseID: 't1',
    } as Parameters<NonNullable<Options['canUseTool']>>[2]);
    assert.equal(decision?.behavior, 'deny');
    assert.deepEqual(modes, [], 'a chat never switches permission mode');
    assert.deepEqual(ids, ['sdk-chat-1']);
    rt.close('s1');
    await soon(rt.run({ ...chat, sdkSessionId: 'sdk-chat-1' }, chatSink, new AbortController().signal));
    assert.equal(seen[1]?.resume, 'sdk-chat-1');
  } finally {
    rt.closeAll();
    if (prevHome === undefined) delete process.env.EZAI_HOME;
    else process.env.EZAI_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a new model restarts the process only when the env names the model', async () => {
  const base = fakeSdk();
  const launched: Options[] = [];
  const rt = new ClaudeRuntime(async () => {
    const query = await base();
    return (params) => {
      launched.push(params.options);
      return query(params);
    };
  });
  const turn = (over: Partial<TurnInput>) => soon(rt.run(input(over), sink, new AbortController().signal));
  try {
    await turn({ model: 'a' });
    await turn({ model: 'b' });
    assert.equal(launched.length, 1, 'a model change on the same env is switched live');
    await turn({ model: 'b', envModel: 'b' });
    await turn({ model: 'b', envModel: 'b' });
    assert.equal(launched.length, 2);
    await turn({ model: 'c', envModel: 'c' });
    assert.equal(launched.length, 3);
    assert.equal(launched[2]?.model, 'c');
  } finally {
    rt.closeAll();
  }
});

test('memory: code sessions append it to the Claude Code preset, chats to their prompt, and a change starts a new process that resumes', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'ezai-memory-'));
  const prevHome = process.env.EZAI_HOME;
  const seen: Options[] = [];
  const base = fakeSdk();
  const rt = new ClaudeRuntime(async () => {
    const query = await base();
    return (params) => {
      seen.push(params.options);
      return query(params);
    };
  });
  try {
    await soon(rt.run(input(), sink, new AbortController().signal));
    assert.deepEqual(seen[0]?.systemPrompt, { type: 'preset', preset: 'claude_code', snapshot: false });
    const memory = 'Memory from ezAI (set by the user):\n\n## Commits\nShort messages.';
    await soon(rt.run(input({ memory, sdkSessionId: 'sdk-1' }), sink, new AbortController().signal));
    assert.equal(seen.length, 2, 'a new memory needs a new process');
    assert.deepEqual(seen[1]?.systemPrompt, { type: 'preset', preset: 'claude_code', snapshot: false, append: memory });
    assert.equal(seen[1]?.resume, 'sdk-1');
    await soon(rt.run(input({ memory, sdkSessionId: 'sdk-1' }), sink, new AbortController().signal));
    assert.equal(seen.length, 2, 'the same memory keeps the warm process');
    await soon(rt.run(input({ sdkSessionId: 'sdk-1' }), sink, new AbortController().signal));
    assert.equal(seen.length, 3, 'memory switched off restarts it too');
    assert.equal(seen[2]?.systemPrompt && typeof seen[2].systemPrompt === 'object' && 'append' in seen[2].systemPrompt, false);
    rt.closeAll();
    // a chat makes its folder in the ezAI home
    process.env.EZAI_HOME = home;
    await soon(rt.run(input({ sid: 'c1', kind: 'chat', memory }), sink, new AbortController().signal));
    const chat = seen[3]?.systemPrompt;
    assert.ok(chat && typeof chat === 'object' && !Array.isArray(chat) && chat.type === 'custom');
    assert.match(
      String(chat.prompt),
      /^You are a helpful assistant in ezAI[\s\S]*\n\nMemory from ezAI \(set by the user\):\n\n## Commits\nShort messages\.$/,
    );
  } finally {
    rt.closeAll();
    if (prevHome === undefined) delete process.env.EZAI_HOME;
    else process.env.EZAI_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a fork starts a new process that resumes at its entry; a refused fork fails the turn and ends that process', async () => {
  const launches: Options[] = [];
  let refuse = false;
  const rt = new ClaudeRuntime(async () => ({ prompt, options }) => {
    launches.push(options);
    async function* stream(): AsyncGenerator<SDKMessage, void> {
      for await (const _ of prompt)
        yield (
          refuse && options.resumeDropsTurn
            ? {
                type: 'result',
                subtype: 'error_during_execution',
                is_error: true,
                errors: ['Resume rejected by --resume-drops-turn: queued message'],
              }
            : { type: 'result', subtype: 'success', is_error: false, result: 'ok' }
        ) as SDKMessage;
    }
    return Object.assign(stream(), {
      interrupt: async () => undefined,
      setModel: async () => {},
      setPermissionMode: async () => undefined,
      applyFlagSettings: async () => {},
      stopTask: async () => {},
      close() {},
      rewindFiles: async () => ({ canRewind: false }),
      mcpServerStatus: async () => [],
      supportedCommands: async () => [],
      toggleMcpServer: async () => {},
    });
  });
  const go = (over: Partial<TurnInput>) => soon(rt.run(input({ sdkSessionId: 'sdk-1', ...over }), sink, new AbortController().signal));
  await go({});
  await go({ fork: { at: 'entry-9', dropsTurn: 'prompt-3' } });
  assert.equal(launches.length, 2, 'the live process had the whole conversation');
  assert.equal(launches[1]?.resume, 'sdk-1');
  assert.equal(launches[1]?.resumeSessionAt, 'entry-9');
  assert.equal(launches[1]?.resumeDropsTurn, 'prompt-3');
  await go({});
  assert.equal(launches.length, 2, 'the forked process goes on');
  await go({ fork: { at: 'entry-1' } });
  assert.equal(launches[2]?.resumeSessionAt, 'entry-1');
  assert.equal(launches[2]?.resumeDropsTurn, undefined);
  refuse = true;
  await assert.rejects(go({ fork: { at: 'entry-1', dropsTurn: 'prompt-2' } }), /Resume rejected by --resume-drops-turn:/);
  await go({});
  assert.equal(launches.length, 5, 'the refused process is not used again');
  assert.equal(launches[4]?.resumeSessionAt, undefined);
  rt.closeAll();
});

test('a code session with computer use gets the computer server and its unasked tools; switching it starts a new process', async () => {
  const seen: Options[] = [];
  const sdk = fakeSdk();
  const rt = new ClaudeRuntime(async () => {
    const q = await sdk();
    return (args) => {
      seen.push(args.options ?? {});
      return q(args);
    };
  });
  const auto = ['mcp__computer__screenshot', 'mcp__computer__cursor_position', 'mcp__computer__wait'];
  try {
    const on = input({ computer: true, computerTool: async () => ({ content: [] }), autoAllowTools: auto });
    await soon(rt.run(on, sink, new AbortController().signal));
    const server = seen[0]?.mcpServers?.computer;
    assert.ok(server && server.type === 'sdk' && server.name === 'computer');
    assert.deepEqual(seen[0]?.allowedTools, auto);
    await soon(rt.run(on, sink, new AbortController().signal));
    assert.equal(seen.length, 1, 'the same process for the next turn');
    await soon(rt.run(input(), sink, new AbortController().signal));
    assert.equal(seen.length, 2);
    assert.equal(seen[1]?.mcpServers, undefined);
    assert.equal(seen[1]?.allowedTools, undefined);
  } finally {
    rt.closeAll();
  }
});

/** Claude Code as the bookkeeping sees it: every start is kept, says what the test tells it to, and ends when `end` is called. */
function scripted() {
  const starts: Array<{ say(m: object): void; end(): void; closed: boolean; efforts: unknown[] }> = [];
  const load =
    async (): Promise<QueryFn> =>
    ({ prompt }) => {
      const waiting: SDKMessage[] = [];
      let wake = () => {};
      let over = false;
      const me = {
        closed: false,
        efforts: [] as unknown[],
        say(m: object) {
          waiting.push(m as SDKMessage);
          wake();
        },
        end() {
          over = true;
          wake();
        },
      };
      starts.push(me);
      void (async () => {
        for await (const _ of prompt) me.say({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
      })();
      async function* stream(): AsyncGenerator<SDKMessage, void> {
        for (;;) {
          const m = waiting.shift();
          if (m) yield m;
          else if (over) return;
          else
            await new Promise<void>((r) => {
              wake = r;
            });
        }
      }
      return Object.assign(stream(), {
        interrupt: async () => undefined,
        setModel: async () => {},
        setPermissionMode: async () => undefined,
        applyFlagSettings: async (s: object) => void me.efforts.push(s),
        stopTask: async () => {},
        close() {
          me.closed = true;
        },
        rewindFiles: async () => ({ canRewind: false }),
        mcpServerStatus: async () => [],
        supportedCommands: async () => [],
        toggleMcpServer: async () => {},
      });
    };
  const told: string[] = [];
  const watching: SessionHost = {
    ...host,
    task: (t) => told.push(`${t.id} ${t.status}`),
    process: (ctl) => told.push(ctl ? 'up' : 'down'),
    note: (line) => told.push(line),
  };
  return { starts, told, watching, rt: new ClaudeRuntime(load) };
}
const tick = () => new Promise((r) => setTimeout(r, 10));
const started = (id: string) => ({ type: 'system', subtype: 'task_started', task_id: id, description: id, is_backgrounded: true });
const live = (...ids: string[]) => ({
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: ids.map((task_id) => ({ task_id, task_type: 'local_agent', description: task_id })),
});

test('a new effort is switched in the running process', async () => {
  const { starts, told, watching, rt } = scripted();
  const go = (over: Partial<TurnInput>) => soon(rt.run(input({ host: watching, ...over }), sink, new AbortController().signal));
  await go({ effort: 'high' });
  await go({ effort: 'medium' });
  await go({ effort: 'medium' });
  await go({ effort: 'default' });
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0]?.efforts, [{ effortLevel: 'medium' }, { effortLevel: null }]);
  assert.deepEqual(told, ['up', 'effort high -> medium', 'effort medium -> default']);
});

test('running agents keep their process when a setting changes; it restarts with the first message after them', async () => {
  const { starts, told, watching, rt } = scripted();
  const go = (over: Partial<TurnInput> = {}) => soon(rt.run(input({ host: watching, ...over }), sink, new AbortController().signal));
  await go();
  starts[0]?.say(started('a1'));
  await tick();
  await go({ memory: 'new text', mcpKey: 'k' });
  assert.equal(starts.length, 1);
  assert.ok(told.includes('keeping the engine for 1 running tasks; new settings wait for them: memory, MCP servers'), told.join('\n'));
  starts[0]?.say({ type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'completed' });
  await tick();
  await go({ memory: 'new text', mcpKey: 'k' });
  assert.equal(starts.length, 2);
  assert.equal(starts[0]?.closed, true);
  assert.ok(told.includes('closing the engine: changed: memory, MCP servers'), told.join('\n'));
});

test('another account does not wait for agents, and the log says what stopped', async () => {
  const { starts, told, watching, rt } = scripted();
  const go = (over: Partial<TurnInput> = {}) => soon(rt.run(input({ host: watching, ...over }), sink, new AbortController().signal));
  await go();
  starts[0]?.say(started('a1'));
  await tick();
  await go({ credentialVersion: 2 });
  assert.equal(starts.length, 2);
  assert.ok(told.includes('closing the engine: changed: sign-in; 1 running tasks stop with it'), told.join('\n'));
});

test('a replaced process that ends late does not take the new one away', async () => {
  const { starts, told, watching, rt } = scripted();
  const go = (over: Partial<TurnInput> = {}) => soon(rt.run(input({ host: watching, ...over }), sink, new AbortController().signal));
  await go();
  await go({ memory: 'new' });
  starts[1]?.say(started('b1'));
  await tick();
  starts[0]?.say(started('late'));
  starts[0]?.end();
  await tick();
  assert.deepEqual(
    told.filter((l) => !l.startsWith('closing')),
    ['up', 'down', 'up', 'b1 running'],
  );
});

test('the list of live background tasks counts a resumed agent, and one that left without a word has stopped', async () => {
  const { starts, told, watching, rt } = scripted();
  const go = (over: Partial<TurnInput> = {}) => soon(rt.run(input({ host: watching, ...over }), sink, new AbortController().signal));
  await go();
  const say = async (...m: object[]) => {
    for (const x of m) starts[0]?.say(x);
    await tick();
  };
  await say(started('a1'), live('a1'), { type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'completed' }, live());
  await say(live('a1', 'a2'));
  assert.deepEqual(told.slice(1), ['a1 running', 'a1 completed', 'a1 running', 'a2 running']);
  await go({ memory: 'new' });
  assert.equal(starts.length, 1, 'the resumed agents keep the process');
  await say(live('a2'));
  assert.equal(told.at(-1), 'a1 stopped');
});
