// Stand-in for `codex app-server` (EZAI_CODEX_BIN), speaking the subset ezAI uses.
// Prompt markers: [tool] asks to run a command ([decision] answers with the decision it got), [edit] asks to change a file in its folder ([edit:outside] outside it, [edit:git] its .git/config), [limit] hits the usage limit ([limit:<code>] another one; with [slow] after 600 ms), [resumed] reports the thread/resume parameters, [policy] the approval and sandbox policy of turn/start, [slow] streams slowly, [long] takes two seconds per chunk unless interrupted, [slowstart] streams a first chunk and answers turn/start late, [provider] reports the custom model provider of CODEX_HOME/config.toml, the model of thread/start and a hash of EZAI_API_KEY, [instructions] the developer instructions of the last thread/start or thread/resume (null when none), [compactconfig] the `config` of the last thread/start or thread/resume (null when none), [skills] the folders in CODEX_HOME/skills and the skills.config override it was started with, [mcpconfig] the text of CODEX_HOME/config.toml and the EZAI_MCP_SECRET_* variables (hashed), [mcptool] asks to approve a call of the tool `echo` of the first MCP server in config.toml, as an elicitation, [browser] connects to the side browser's MCP server of the thread config, lists its tools and runs tabs after the approval ([browser:navigate] navigate instead).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('codex-cli 0.0.0-fake');
  process.exit(0);
}

// One line from ezAI: a request, a notification, or the answer to an approval the fake asked for.
interface ApprovalAnswer {
  decision?: string;
  action?: string;
}
interface Incoming {
  id?: number;
  method?: string;
  params?: {
    threadId?: string;
    model?: string;
    developerInstructions?: string;
    config?: Record<string, unknown>;
    input?: { text?: string }[];
    approvalPolicy?: string;
    sandboxPolicy?: { type?: string };
  };
  result?: ApprovalAnswer;
}

const home = process.env.CODEX_HOME ?? '.';
const auth = join(home, 'fake-auth.json');
const send = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
const notify = (method: string, params: object) => send({ method, params });
const waiting = new Map<number, (result: ApprovalAnswer | undefined) => void>();
let nextRequest = 1000;
const ask = (method: string, params: object) =>
  new Promise<ApprovalAnswer | undefined>((resolve) => {
    const id = nextRequest++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let threads = 0,
  turns = 0;
let interrupted = false;
let resumed: unknown = null;
let policy: unknown = null;
let startModel: string | null = null;
let instructions: string | null = null;
/** The `config` overrides of the last thread/start or thread/resume. */
let threadConfig: Record<string, unknown> | null = null;

type BrowserServer = { url: string; env_http_headers?: Record<string, string> };
/** Posts one JSON-RPC request to the side browser's MCP server of the thread config, as Codex does, with the header from its env. */
async function browserRpc(method: string, params: object): Promise<{ status: number; body: unknown }> {
  const b = threadConfig?.['mcp_servers.browser'] as BrowserServer;
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  for (const [name, env] of Object.entries(b.env_http_headers ?? {})) headers[name] = process.env[env] ?? '';
  const res = await fetch(b.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}

/** The `key = "value"` lines of config.toml that name the model provider; a value is a JSON string. */
function providerReport(): Record<string, unknown> {
  const file = join(home, 'config.toml');
  const toml = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const out: Record<string, unknown> = {};
  for (const key of ['model_provider', 'base_url', 'env_key', 'wire_api']) {
    const v = new RegExp(`^${key} = (.+)$`, 'm').exec(toml)?.[1];
    out[key] = v === undefined ? null : JSON.parse(v);
  }
  const key = process.env.EZAI_API_KEY;
  out.key = key ? `sha:${createHash('sha256').update(key).digest('hex').slice(0, 12)}` : null;
  out.model = startModel;
  return out;
}
const limits = {
  primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_900_000_000 },
  secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1_900_500_000 },
};

async function runTurn(threadId: string | undefined, turnId: string, text: string): Promise<void> {
  notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
  const limit = /\[limit(?::(\w+))?\]/.exec(text);
  if (limit) {
    if (text.includes('[slow]')) await sleep(600);
    notify('turn/completed', {
      threadId,
      turn: {
        id: turnId,
        status: 'failed',
        error: { message: 'You hit your usage limit.', codexErrorInfo: limit[1] ?? 'usageLimitExceeded' },
      },
    });
    return;
  }
  let reply = `Codex: ${text}`;
  if (text.includes('[resumed]')) reply = JSON.stringify(resumed);
  if (text.includes('[policy]')) reply = JSON.stringify(policy);
  if (text.includes('[instructions]')) reply = `Instructions: ${instructions}`;
  if (text.includes('[compactconfig]')) {
    // the side browser's server is in the config of every code session; this marker is about the compaction settings
    const { 'mcp_servers.browser': _browser, ...rest } = threadConfig ?? {};
    reply = JSON.stringify(threadConfig ? rest : null);
  }
  if (text.includes('[provider]')) reply = JSON.stringify(providerReport());
  if (text.includes('[mcpconfig]')) {
    const file = join(home, 'config.toml');
    const env = Object.fromEntries(
      Object.entries(process.env)
        .filter(([k]) => k.startsWith('EZAI_MCP_SECRET_'))
        .map(([k, v]) => [
          k,
          `sha:${createHash('sha256')
            .update(v ?? '')
            .digest('hex')
            .slice(0, 12)}`,
        ]),
    );
    reply = JSON.stringify({ toml: existsSync(file) ? readFileSync(file, 'utf8') : null, env });
  }
  if (text.includes('[browser]')) {
    // [browser] lists the side browser's tools and runs tabs; [browser:navigate] asks to open a page first
    const b = threadConfig?.['mcp_servers.browser'] as BrowserServer | undefined;
    if (!b) reply = 'no browser';
    else {
      const init = await browserRpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-codex' } });
      const list = await browserRpc('tools/list', {});
      const tools = ((list.body as { result: { tools: { name: string }[] } }).result.tools ?? []).map((x) => x.name);
      const tool = text.includes('[browser:navigate]') ? 'navigate' : 'tabs';
      const args = tool === 'navigate' ? { url: 'https://example.com' } : {};
      const item = { type: 'mcpToolCall', id: `mcp-${turnId}`, server: 'browser', tool, arguments: args, status: 'inProgress' };
      notify('item/started', { threadId, turnId, item });
      const answer = await ask('mcpServer/elicitation/request', {
        threadId,
        turnId,
        serverName: 'browser',
        mode: 'form',
        message: `Allow browser to run ${tool}?`,
        requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call' },
      });
      const ok = answer?.action === 'accept';
      const called = ok ? await browserRpc('tools/call', { name: tool, arguments: args }) : null;
      const result = (called?.body as { result?: { content?: { text?: string }[] } } | null)?.result;
      notify('item/completed', { threadId, turnId, item: { ...item, status: ok ? 'completed' : 'failed', result: result ?? null } });
      const keys = Object.keys(b).sort();
      reply = JSON.stringify({ init: init.status, tools, keys, approved: ok, text: result?.content?.[0]?.text ?? null });
    }
  }
  if (text.includes('[mcptool]')) {
    const file = join(home, 'config.toml');
    const server = /^\[mcp_servers\.([\w-]+)\]$/m.exec(existsSync(file) ? readFileSync(file, 'utf8') : '')?.[1] ?? 'none';
    const item = { type: 'mcpToolCall', id: `mcp-${turnId}`, server, tool: 'echo', arguments: { text: 'hi' }, status: 'inProgress' };
    notify('item/started', { threadId, turnId, item });
    const answer = await ask('mcpServer/elicitation/request', {
      threadId,
      turnId,
      serverName: server,
      mode: 'form',
      message: `Allow ${server} to run echo?`,
      requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call' },
    });
    const ok = answer?.action === 'accept';
    notify('item/completed', { threadId, turnId, item: { ...item, status: ok ? 'completed' : 'failed', result: ok ? 'echo: hi' : null } });
    reply = ok ? 'MCP accepted' : 'MCP declined';
  }
  if (text.includes('[skills]')) {
    const dir = join(home, 'skills');
    const config = process.argv.find((a) => a.startsWith('skills.config=')) ?? null;
    reply = JSON.stringify({ linked: existsSync(dir) ? readdirSync(dir).sort() : [], config });
  }
  const edit = /\[edit(:outside|:git)?\]/.exec(text);
  if (edit) {
    const path = edit[1] === ':outside' ? '/etc/hosts' : join(process.cwd(), edit[1] === ':git' ? '.git/config' : 'a.txt');
    const item = {
      type: 'fileChange',
      id: `edit-${turnId}`,
      changes: [{ path, kind: { type: 'update' }, diff: '+x' }],
      status: 'inProgress',
    };
    notify('item/started', { threadId, turnId, item });
    const answer = await ask('item/fileChange/requestApproval', { threadId, turnId, itemId: item.id });
    const ok = answer?.decision === 'accept';
    notify('item/completed', { threadId, turnId, item: { ...item, status: ok ? 'completed' : 'declined' } });
    reply = ok ? 'Edited.' : 'Edit declined.';
  }
  if (text.includes('[tool]')) {
    const item = {
      type: 'commandExecution',
      id: `cmd-${turnId}`,
      command: 'echo hi',
      cwd: process.cwd(),
      status: 'inProgress',
      aggregatedOutput: null,
      exitCode: null,
    };
    notify('item/started', { threadId, turnId, item });
    const answer = await ask('item/commandExecution/requestApproval', {
      threadId,
      turnId,
      itemId: item.id,
      command: item.command,
      cwd: item.cwd,
    });
    const ok = answer?.decision === 'accept' || answer?.decision === 'acceptForSession';
    notify('item/completed', {
      threadId,
      turnId,
      item: { ...item, status: ok ? 'completed' : 'declined', aggregatedOutput: ok ? 'hi' : '', exitCode: ok ? 0 : null },
    });
    reply = !ok ? 'Okay, skipped.' : text.includes('[decision]') ? String(answer?.decision) : 'Done.';
  }
  const id = `msg-${turnId}`;
  const size = Math.max(1, Math.ceil(reply.length / 3));
  for (let at = 0; at < reply.length; at += size) {
    if (interrupted) break;
    notify('item/agentMessage/delta', { threadId, turnId, itemId: id, delta: reply.slice(at, at + size) });
    if (text.includes('[long]')) for (let waited = 0; waited < 2000 && !interrupted; waited += 50) await sleep(50);
    else await sleep(text.includes('[slow]') ? 400 : 5);
  }
  if (!interrupted) notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id, text: reply } });
  const last = {
    totalTokens: 1200,
    inputTokens: 1000,
    cachedInputTokens: 400,
    cacheWriteInputTokens: 0,
    outputTokens: 200,
    reasoningOutputTokens: 0,
  };
  notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: last, last, modelContextWindow: 200_000 } });
  notify('turn/completed', { threadId, turn: { id: turnId, status: interrupted ? 'interrupted' : 'completed' } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line) as Incoming;
  if (!m.method) {
    if (m.id !== undefined) {
      waiting.get(m.id)?.(m.result);
      waiting.delete(m.id);
    }
    return;
  }
  if (m.id === undefined) return;
  const reply = (result: object) => send({ id: m.id, result });
  const p = m.params ?? {};
  switch (m.method) {
    case 'initialize':
      reply({ userAgent: 'fake-codex' });
      break;
    case 'thread/start':
      startModel = p.model ?? null;
      instructions = p.developerInstructions ?? null;
      threadConfig = p.config ?? null;
      reply({ thread: { id: `thr_${process.pid}_${++threads}` } });
      break;
    case 'thread/resume':
      resumed = p;
      instructions = p.developerInstructions ?? null;
      threadConfig = p.config ?? null;
      reply({ thread: { id: p.threadId } });
      break;
    case 'turn/start': {
      const turnId = `turn_${++turns}`;
      const text = p.input?.[0]?.text ?? '';
      interrupted = false;
      policy = { approvalPolicy: p.approvalPolicy, sandboxPolicy: p.sandboxPolicy?.type };
      const start = () => {
        reply({ turn: { id: turnId, status: 'inProgress' } });
        void runTurn(p.threadId, turnId, text);
      };
      if (text.includes('[slowstart]')) {
        notify('item/agentMessage/delta', { threadId: p.threadId, turnId, itemId: `msg-${turnId}`, delta: 'Starting' });
        setTimeout(start, 500);
      } else start();
      break;
    }
    case 'thread/compact/start': {
      // like Codex: a turn of its own that holds one contextCompaction item, its id only in the notifications
      const turnId = `turn_${++turns}`;
      reply({});
      notify('turn/started', { threadId: p.threadId, turn: { id: turnId, status: 'inProgress' } });
      const item = { id: `compact-${turnId}`, type: 'contextCompaction' };
      notify('item/started', { threadId: p.threadId, turnId, item });
      notify('item/completed', { threadId: p.threadId, turnId, item });
      notify('turn/completed', { threadId: p.threadId, turn: { id: turnId, status: 'completed' } });
      break;
    }
    case 'turn/interrupt':
      interrupted = true;
      reply({});
      break;
    case 'account/read':
      reply({
        account: existsSync(auth) ? { type: 'chatgpt', email: 'test@example.com', planType: 'plus' } : null,
        requiresOpenaiAuth: true,
      });
      break;
    case 'account/login/start': {
      reply({ type: 'chatgpt', loginId: 'login-1', authUrl: 'https://auth.openai.com/oauth/authorize?fake=1' });
      setTimeout(
        () => {
          mkdirSync(home, { recursive: true });
          writeFileSync(auth, '{}');
          notify('account/login/completed', { loginId: 'login-1', success: true, error: null });
        },
        Number(process.env.EZAI_FAKE_LOGIN_MS ?? 600),
      );
      break;
    }
    case 'account/logout':
      rmSync(auth, { force: true });
      reply({});
      break;
    case 'account/rateLimits/read':
      reply({ rateLimits: limits });
      break;
    case 'model/list':
      reply({
        data: [
          { id: 'gpt-test', model: 'gpt-test', displayName: 'GPT Test' },
          { id: 'gpt-test-mini', model: 'gpt-test-mini', displayName: 'GPT Test mini' },
        ],
        nextCursor: null,
      });
      break;
    default:
      send({ id: m.id, error: { code: -32601, message: 'unknown method' } });
  }
});
