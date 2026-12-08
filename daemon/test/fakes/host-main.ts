// A session host on the scripted runtime, with markers for what only a host offers:
//   [env]      asks the daemon for the account's environment and answers with the names in it (never the values)
//   [browser]  calls the browser tool `click` (with [slow]: after 300 ms) and answers with the text of its result
//   [auto]     after the turn the "engine" starts a turn of its own; a message injected meanwhile lands in its answer
//   [crash]    reports a tool call after 1.2 s and throws outside the turn 300 ms later: the host stops on an uncaught exception
// EZAI_TEST_HOST_IDLE_MS, EZAI_TEST_HOST_AWAY_MS and EZAI_TEST_HOST_CAP shorten the host's exit timers and outbox cap.
import { randomUUID } from 'node:crypto';
import { hostArgs, runHost } from '../../src/host/run-host.ts';
import type { ToolResult } from '../../src/sessions/browser-tools.ts';
import { defaultEngines } from '../../src/sessions/engines.ts';
import type { SessionHost, TurnInput, TurnSink } from '../../src/sessions/runtime.ts';
import { FakeRuntime } from './fake-runtime.ts';
import { fakeEngines } from './index.ts';
import { sleep } from './streaming.ts';

type BrowserCall = (name: string, args: unknown) => Promise<ToolResult>;

class HostFakeRuntime extends FakeRuntime {
  /** Set by the stand-in browser server below: the function a real MCP server would call per tool. */
  browserCall: BrowserCall | null = null;
  /** The engine-started turn that runs now, and what was injected into it. */
  private auto: { injected: string[] } | null = null;

  override async run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    if (input.prompt.includes('[env]')) {
      const env = await input.env();
      sink.message([{ type: 'text', text: `env: ${Object.keys(env).sort().join(',')}` }], input.model);
      return;
    }
    if (input.prompt.includes('[browser]')) {
      await input.browserServer?.();
      if (input.prompt.includes('[slow]')) await sleep(300, signal);
      const result = await this.browserCall?.('click', { text: 'Go' });
      const said = result?.content.map((c) => (c.type === 'text' ? c.text : '(image)')).join(' ');
      sink.message([{ type: 'text', text: `browser${result?.isError ? ' error' : ''}: ${said}` }], input.model);
      return;
    }
    if (input.prompt.includes('[crash]')) {
      sink.delta(randomUUID(), 'text', 'About to crash.');
      await sleep(1200, signal);
      sink.tool({ type: 'tool_use', toolUseId: `tu_${randomUUID()}`, name: 'Bash', input: { command: 'last words' } });
      setTimeout(() => {
        throw new Error('the engine fell over (fake)');
      }, 300);
      await sleep(5000, signal);
      return;
    }
    await super.run(input, sink, signal);
    const host = input.host;
    if (input.prompt.includes('[auto]') && host) setTimeout(() => void this.autoTurn(host), 100);
  }

  private async autoTurn(host: SessionHost): Promise<void> {
    const turn = host.autoTurn();
    if (!turn) return;
    const state: { injected: string[] } = { injected: [] };
    this.auto = state;
    let failure: unknown;
    try {
      const id = randomUUID();
      for (const chunk of ['Auto ', 'turn', '.']) {
        if (turn.signal.aborted) break;
        turn.sink.delta(id, 'text', chunk);
        await sleep(200, turn.signal);
      }
      const injected = state.injected.map((p) => ` Injected: ${p}`).join('');
      if (!turn.signal.aborted) turn.sink.message([{ type: 'text', text: `Auto turn.${injected}` }], undefined, id);
    } catch (e) {
      failure = e;
    }
    this.auto = null;
    turn.end(failure);
  }

  inject(_sid: string, prompt: string): boolean {
    if (!this.auto) return false;
    this.auto.injected.push(prompt);
    return true;
  }
}

const positive = (name: string): number | undefined => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : undefined;
};

const runtime = new HostFakeRuntime();
await runHost({
  ...hostArgs(process.argv.slice(2)),
  engines: { ...defaultEngines, ...fakeEngines(), claudeCode: () => runtime },
  browserServer: async (call) => {
    runtime.browserCall = call;
    return {};
  },
  idleExitMs: positive('EZAI_TEST_HOST_IDLE_MS'),
  awayExitMs: positive('EZAI_TEST_HOST_AWAY_MS'),
  unusedExitMs: positive('EZAI_TEST_HOST_UNUSED_MS'),
  outboxCap: positive('EZAI_TEST_HOST_CAP'),
});
process.exit();
