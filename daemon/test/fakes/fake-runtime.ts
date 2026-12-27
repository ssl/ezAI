import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentTask } from '../../../protocol/index.ts';
import { RpcPeer } from '../../src/lib/jsonrpc.ts';
import { stdioEnv } from '../../src/lib/mcp-client.ts';
import { SAID } from '../../src/modules/master/planner.ts';
import { RESUME_REJECTED, type Runtime, type SessionHost, type TurnInput, type TurnSink } from '../../src/sessions/runtime.ts';
import { HANDOVER_INSTRUCTIONS } from '../../src/sessions/transfer.ts';
import { chunkText, sleep } from './streaming.ts';

const SECRET_ENV = /KEY|TOKEN|SECRET/;
const sha = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 12);

/** Every variable by name; a secret's value only as a hash ('' stays ''), so a test can compare accounts without seeing a key. */
export function envReport(env: Record<string, string>): { names: string[]; values: Record<string, string> } {
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) values[k] = SECRET_ENV.test(k) && v ? `sha:${sha(v)}` : v;
  return { names: Object.keys(env).sort(), values };
}

function cwdSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

type Entry = { type: string; uuid: string; parentUuid: string | null; message: unknown };

/**
 * A transcript like Claude Code's: per turn a user entry (uuid = the message id) and an assistant entry, chained by parentUuid.
 * `fork` resumes at its entry; with `dropsTurn` everything after that entry has to belong to that turn, else it is refused
 * the way Claude Code refuses, as is any fork of a prompt with [reject-resume].
 */
function record(input: TurnInput, sdkId: string): void {
  const dir = join(input.configDir, 'projects', input.cwd ? cwdSlug(input.cwd) : 'chat');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sdkId}.jsonl`);
  const entries: Entry[] = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  const byId = new Map(entries.map((e) => [e.uuid, e]));
  let parent = entries.at(-1)?.uuid ?? null;
  const fork = input.fork;
  if (fork) {
    if (!byId.has(fork.at)) throw new Error(`Claude Code run failed: no entry ${fork.at}`);
    const prompts: string[] = [];
    for (let e = parent ? byId.get(parent) : undefined; e && e.uuid !== fork.at; e = e.parentUuid ? byId.get(e.parentUuid) : undefined)
      if (e.type === 'user') prompts.push(e.uuid);
    if (fork.dropsTurn && (input.prompt.includes('[reject-resume]') || prompts.some((p) => p !== fork.dropsTurn)))
      throw new Error(`Claude Code run failed: ${RESUME_REJECTED} the entries after ${fork.at} are not all of turn ${fork.dropsTurn}`);
    parent = fork.at;
  }
  const user: Entry = {
    type: 'user',
    uuid: input.messageId ?? randomUUID(),
    parentUuid: parent,
    message: { role: 'user', content: input.prompt },
  };
  const reply: Entry = { type: 'assistant', uuid: randomUUID(), parentUuid: user.uuid, message: { role: 'assistant', content: [] } };
  appendFileSync(file, `${JSON.stringify(user)}\n${JSON.stringify(reply)}\n`);
}

/** Starts the session's MCP server `name` the way an engine does, and calls one of its tools. */
export async function callMcpTool(
  input: TurnInput,
  name: string,
  tool: string,
  args: unknown,
  signal: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  const s = ((await input.mcpServers?.()) ?? []).find((m) => m.name === name);
  if (s?.transport !== 'stdio') return { text: `no MCP server ${name}`, isError: true };
  const peer = new RpcPeer({ command: s.command, args: s.args, env: stdioEnv(s.env), jsonrpc: true }, {});
  const stop = () => peer.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    await peer.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
    peer.notify('notifications/initialized');
    const r = (await peer.request('tools/call', { name: tool, arguments: args }, 0)) as {
      content?: Array<{ text?: string }>;
      isError?: boolean;
    };
    return { text: (r.content ?? []).map((c) => c.text ?? '').join(''), isError: !!r.isError };
  } finally {
    signal.removeEventListener('abort', stop);
    peer.close();
  }
}

/**
 * Scripted runtime: answers "Echo: <prompt>" in chunks, and a plan the master asks for with the words the user said. Prompt markers: [tool] asks approval for a Bash call, [askrule] one the user's own rules say to ask for, [limit]
 * hits the usage limit, [fablelimit] the weekly Fable limit, [slow] and [long] stream slowly, [subagent] runs a Task with subagent parts, [bg] starts a
 * background task, [fork] answers with the fork it was given, [reject-resume] has a fork refused, [env] answers with the env it was given (secrets as a sha256 prefix, see `envReport`) and `envModel`, [memory] answers with the memory it was given, [skills] with the skills in its config dir and the skills key, [mcp] with the names of the MCP servers it was given and their key, `[sessions <tool> {json}]` calls a session tool through the real MCP server (asking the approval an engine asks first) and answers with its text, [cost] reports a price with the usage, `[computer <tool> {json}]` calls a computer tool (asking the approval Claude Code asks first, unless it is allowed without) and answers with its text, `[image <tool> {json}]` calls a picture tool and answers with its text.
 */
export class FakeRuntime implements Runtime {
  /** sid -> fake process (only its background tasks matter). */
  private procs = new Map<
    string,
    { host: SessionHost; timers: Map<string, ReturnType<typeof setTimeout>>; tasks: Map<string, AgentTask> }
  >();

  private proc(input: TurnInput) {
    let p = this.procs.get(input.sid);
    if (!p && input.host) {
      const host = input.host;
      const np = { host, timers: new Map<string, ReturnType<typeof setTimeout>>(), tasks: new Map<string, AgentTask>() };
      this.procs.set(input.sid, np);
      host.process({
        stopTask: async (taskId) => this.endTask(input.sid, taskId, 'stopped'),
        close: () => this.close(input.sid),
      });
      p = np;
    }
    return p;
  }

  private endTask(sid: string, taskId: string, status: AgentTask['status']): void {
    const p = this.procs.get(sid);
    const t = p?.tasks.get(taskId);
    if (!p || !t || t.status !== 'running') return;
    const timer = p.timers.get(taskId);
    if (timer) clearTimeout(timer);
    p.timers.delete(taskId);
    const done: AgentTask = {
      ...t,
      status,
      endedAt: new Date().toISOString(),
      summary: status === 'completed' ? 'fake background task finished' : 'stopped by the user',
    };
    p.tasks.set(taskId, done);
    p.host.task(done);
  }

  close(sid: string): void {
    const p = this.procs.get(sid);
    if (!p) return;
    for (const id of [...p.tasks.keys()]) this.endTask(sid, id, 'stopped');
    this.procs.delete(sid);
    p.host.process(null);
  }
  closeAll(): void {
    for (const sid of [...this.procs.keys()]) this.close(sid);
  }

  async run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    const { prompt } = input;
    // asked for a handover document: answer nothing, so the daemon writes its own deterministic one from the transcript
    if (prompt.startsWith(HANDOVER_INSTRUCTIONS)) return;
    const proc = this.proc(input);
    let sdkId = input.sdkSessionId;
    if (!sdkId) {
      sdkId = `fake-${randomUUID()}`;
      sink.sdkSession(sdkId);
    }
    // Claude chats keep a process (host) and a transcript of their own too
    if ((input.kind === 'code' && input.cwd) || (input.kind === 'chat' && input.host)) record(input, sdkId);
    // every turn reports a seven_day limit of 10% and a context fill of 1000/200000
    sink.rateLimit({
      status: 'allowed',
      rateLimitType: 'seven_day',
      utilization: 0.1,
      resetsAt: Math.floor(Date.now() / 1000) + 7 * 86400,
    });
    const delay = prompt.includes('[long]') ? 1000 : prompt.includes('[slow]') ? 300 : 0;

    // the master asking for a plan: this "model" answers with what the user said, so a test says the plan it wants
    if (prompt.includes(SAID)) {
      await this.reply(input, sink, signal, prompt.slice(prompt.lastIndexOf(SAID) + SAID.length), 0);
      return;
    }

    if (prompt.includes('[env]')) {
      await this.reply(input, sink, signal, JSON.stringify({ ...envReport(await input.env()), envModel: input.envModel ?? null }), delay);
      return;
    }

    if (prompt.includes('[fork]')) {
      await this.reply(input, sink, signal, `Fork: ${JSON.stringify(input.fork ?? null)}`, delay);
      return;
    }

    if (prompt.includes('[memory]')) {
      await this.reply(input, sink, signal, `Memory: ${input.memory ?? 'none'}`, delay);
      return;
    }

    if (prompt.includes('[skills]')) {
      const dir = join(input.configDir, 'skills');
      const linked = existsSync(dir) ? readdirSync(dir).sort() : [];
      await this.reply(input, sink, signal, `Skills: ${linked.join(', ') || 'none'} key: ${input.skills ?? 'none'}`, delay);
      return;
    }

    if (prompt.includes('[mcp]')) {
      const names = ((await input.mcpServers?.()) ?? []).map((m) => `${m.name}(${m.transport})`);
      await this.reply(input, sink, signal, `MCP: ${names.join(', ') || 'none'} key: ${input.mcpKey ?? 'none'}`, delay);
      return;
    }

    const sessions = /\[sessions (\w+) (\{.*\})\]/.exec(prompt);
    if (sessions?.[1] && sessions[2]) {
      const tool = sessions[1];
      const args: unknown = JSON.parse(sessions[2]);
      const toolUseId = `tu_${randomUUID()}`;
      sink.tool({ type: 'tool_use', toolUseId, name: `mcp__ezai__${tool}`, input: args });
      const d = await sink.approval({ tool: `mcp__ezai__${tool}`, input: args });
      const r = d.allow ? await callMcpTool(input, 'ezai', tool, args, signal) : { text: 'denied by the engine', isError: true };
      if (signal.aborted) return;
      sink.tool({ type: 'tool_result', toolUseId, content: r.text, ...(r.isError ? { isError: true } : {}) });
      await this.reply(input, sink, signal, `${r.isError ? 'Tool error' : 'Tool'}: ${r.text}`, delay);
      return;
    }

    const image = /\[image (\w+) (\{.*?\})\]/.exec(prompt);
    if (image?.[1] && image[2]) {
      const name = `mcp__images__${image[1]}`;
      const toolUseId = `tu_${randomUUID()}`;
      const args: unknown = JSON.parse(image[2]);
      sink.tool({ type: 'tool_use', toolUseId, name, input: args });
      const r = input.drawing && input.imageTool ? await input.imageTool(image[1], args) : null;
      if (signal.aborted) return;
      const said = r ? r.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join(' ') : `No such tool available: ${name}`;
      const images = r?.content.flatMap((c) => (c.type === 'image' ? [{ mediaType: c.mimeType, data: c.data }] : [])) ?? [];
      sink.tool({
        type: 'tool_result',
        toolUseId,
        content: said,
        ...(images.length ? { images } : {}),
        ...(r && !r.isError ? {} : { isError: true }),
      });
      await this.reply(input, sink, signal, `Image: ${said}`, delay);
      return;
    }

    const computer = /\[computer (\w+) (\{.*?\})\]/.exec(prompt);
    if (computer?.[1] && computer[2]) {
      const name = `mcp__computer__${computer[1]}`;
      const args: unknown = JSON.parse(computer[2]);
      const toolUseId = `tu_${randomUUID()}`;
      sink.tool({ type: 'tool_use', toolUseId, name, input: args });
      if (!input.computer || !input.computerTool) {
        sink.tool({ type: 'tool_result', toolUseId, content: `No such tool available: ${name}`, isError: true });
        await this.reply(input, sink, signal, 'Computer: none', delay);
        return;
      }
      // like Claude Code: what allowedTools lists runs without asking
      const d = input.autoAllowTools?.includes(name) ? { allow: true } : await sink.approval({ tool: name, input: args });
      const r = d.allow
        ? await input.computerTool(computer[1], args)
        : { content: [{ type: 'text' as const, text: 'denied' }], isError: true };
      if (signal.aborted) return;
      const said = r.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join(' ');
      const images = r.content.flatMap((c) => (c.type === 'image' ? [{ mediaType: c.mimeType, data: c.data }] : []));
      sink.tool({
        type: 'tool_result',
        toolUseId,
        content: said,
        ...(images.length ? { images } : {}),
        ...(r.isError ? { isError: true } : {}),
      });
      await this.reply(input, sink, signal, `${r.isError ? 'Computer error' : 'Computer'}: ${said}`, delay);
      return;
    }

    if (prompt.includes('[limit]')) {
      sink.limit('Usage limit reached (fake)');
      return;
    }

    if (prompt.includes('[fablelimit]')) {
      const resetsAt = Math.floor(Date.now() / 1000) + 3 * 86400;
      sink.rateLimit({
        status: 'rejected',
        rateLimitType: 'seven_day_overage_included',
        unifiedWindows: {
          seven_day: { utilization: 0.1, resetsAt, status: 'allowed' },
          seven_day_overage_included: { utilization: 1, resetsAt, status: 'rejected' },
        },
      });
      sink.limit('Fable limit reached (fake)');
      return;
    }

    // like Claude Code's refusal fallback: the session continues on another model
    if (prompt.includes('[refusal]')) {
      input.host?.modelSwitched?.({ from: input.model, to: 'claude-opus-4-8', reason: 'refusal', category: 'cyber' });
      await this.reply(input, sink, signal, 'Answered by the fallback model.', delay);
      return;
    }

    if (prompt.includes('[bg]') && proc) {
      const taskId = `task_${randomUUID().slice(0, 8)}`;
      const t: AgentTask = {
        id: taskId,
        type: 'local_bash',
        description: 'sleep 1.5 (fake)',
        status: 'running',
        background: true,
        startedAt: new Date().toISOString(),
      };
      proc.tasks.set(taskId, t);
      proc.host.task(t);
      proc.timers.set(
        taskId,
        setTimeout(() => this.endTask(input.sid, taskId, 'completed'), prompt.includes('[6s]') ? 6000 : 1500),
      );
      await this.reply(input, sink, signal, 'Started a background task.', delay);
      return;
    }

    if (prompt.includes('[subagent]')) {
      const taskUse = `tu_${randomUUID()}`;
      sink.tool({
        type: 'tool_use',
        toolUseId: taskUse,
        name: 'Task',
        input: { description: 'Find the config', subagent_type: 'Explore', prompt: 'Find the config file' },
      });
      sink.tool({ type: 'text', text: 'Looking for the config.', parentToolUseId: taskUse });
      const readUse = `tu_${randomUUID()}`;
      sink.tool({ type: 'tool_use', toolUseId: readUse, name: 'Read', input: { file_path: '/tmp/config.json' }, parentToolUseId: taskUse });
      sink.tool({ type: 'tool_result', toolUseId: readUse, content: '{"ok":true}', parentToolUseId: taskUse });
      sink.tool({ type: 'tool_result', toolUseId: taskUse, content: 'The config is /tmp/config.json' });
      await this.reply(input, sink, signal, 'Found it.', delay);
      return;
    }

    if (prompt.includes('[todo]')) {
      sink.tool({
        type: 'tool_use',
        toolUseId: `tu_${randomUUID()}`,
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'Write tests', status: 'completed', activeForm: 'Writing tests' },
            { content: 'Fix the bug', status: 'in_progress', activeForm: 'Fixing the bug' },
            { content: 'Ship', status: 'pending', activeForm: 'Shipping' },
          ],
        },
      });
      await this.reply(input, sink, signal, 'Planned.', delay);
      return;
    }

    // approval-shaped tools: Edit (diff), ExitPlanMode (plan), AskUserQuestion (answers come back as updatedInput)
    const special = prompt.includes('[edit]')
      ? { name: 'Edit', input: { file_path: '/tmp/a.txt', old_string: 'one', new_string: 'two' } }
      : prompt.includes('[plan]')
        ? { name: 'ExitPlanMode', input: { plan: '## Plan\n\n1. Do the thing' } }
        : prompt.includes('[ask]')
          ? {
              name: 'AskUserQuestion',
              input: {
                questions: [
                  {
                    question: 'Which colour?',
                    header: 'Colour',
                    multiSelect: false,
                    options: [
                      { label: 'Purple', description: 'Brand' },
                      { label: 'Blue', description: 'Calm' },
                    ],
                  },
                ],
              },
            }
          : null;
    // any tool with any input: `[use Bash {"command":"git status"}]`
    const use = /\[use (\S+) (\{.*\})\]/.exec(prompt);
    if (use?.[1] && use[2]) {
      const request: { tool: string; input: unknown } = { tool: use[1], input: JSON.parse(use[2]) };
      const d = await sink.approval(request);
      if (signal.aborted) return;
      await this.reply(input, sink, signal, d.allow ? 'Used.' : 'Refused.', delay);
      return;
    }

    if (special) {
      const toolUseId = `tu_${randomUUID()}`;
      sink.tool({ type: 'tool_use', toolUseId, name: special.name, input: special.input });
      const d = await sink.approval({ tool: special.name, input: special.input });
      if (signal.aborted) return;
      const answers = d.updatedInput?.answers;
      sink.tool({ type: 'tool_result', toolUseId, content: d.allow ? 'ok' : 'denied', ...(d.allow ? {} : { isError: true }) });
      await this.reply(input, sink, signal, answers ? `Answers: ${JSON.stringify(answers)}` : d.allow ? 'Approved.' : 'Declined.', delay);
      return;
    }

    if (prompt.includes('[askrule]')) {
      const d = await sink.approval({ tool: 'Bash', input: { command: 'echo rule' }, askRule: true });
      if (signal.aborted) return;
      await this.reply(input, sink, signal, d.allow ? 'Used.' : 'Refused.', delay);
      return;
    }

    if (prompt.includes('[tool]')) {
      const toolUseId = `tu_${randomUUID()}`;
      sink.tool({ type: 'tool_use', toolUseId, name: 'Bash', input: { command: 'echo hi' } });
      const d = await sink.approval({ tool: 'Bash', input: { command: 'echo hi' } });
      if (signal.aborted) return;
      if (d.allow) {
        sink.tool({ type: 'tool_result', toolUseId, content: 'hi' });
        await this.reply(input, sink, signal, 'Done.', delay);
      } else {
        sink.tool({ type: 'tool_result', toolUseId, content: 'denied', isError: true });
        await this.reply(input, sink, signal, 'Okay, skipped.', delay);
      }
      return;
    }
    await this.reply(input, sink, signal, `Echo: ${prompt}${input.images?.length ? ` [${input.images.length} image]` : ''}`, delay);
  }

  private async reply(input: TurnInput, sink: TurnSink, signal: AbortSignal, text: string, delay: number): Promise<void> {
    const id = randomUUID();
    let acc = '';
    for (const c of chunkText(text, 3)) {
      if (signal.aborted) return;
      sink.delta(id, 'text', c);
      acc += c;
      if (delay) await sleep(delay, signal);
    }
    if (signal.aborted) return;
    sink.message([{ type: 'text', text: acc }], input.model, id);
    sink.usage({
      ...(input.prompt.includes('[cost]') ? { costUsd: 0.25 } : {}),
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      context: { used: 1000, window: 200000 },
    });
  }
}
