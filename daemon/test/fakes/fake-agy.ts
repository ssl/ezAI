// Stand-in for `agy acp` (EZAI_AGY_BIN), speaking the subset of ACP ezAI uses.
// A file `slow-start` in the agent home holds how many ms the answer to initialize waits.
// Prompt markers: [tool] asks to run a command, [always] asks with only a lasting allow option, [read] asks to read and names only the call id ([read:outside] a file outside the working folder, [read:attached] the first file the message has attached), [fetch] asks to fetch a URL, [other] asks for a call of kind other, [edit] asks to edit a file in the working folder ([edit:outside] one outside it, [edit:git] its .git/config), [pause] streams a first chunk and waits half a second before it asks, [limit] hits the usage limit, [slow] streams slowly, [mcp] answers with the mcpServers of session/new (values hashed). It runs MCP servers over HTTP, not over SSE.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('agy 0.0.0-fake');
  process.exit(0);
}

// ACP messages, as far as this stand-in reads them.
interface PermissionAnswer {
  outcome?: { optionId?: string };
}
interface Incoming {
  id?: number;
  method?: string;
  result?: PermissionAnswer;
  params?: { methodId?: string; sessionId?: string; prompt?: { text?: string }[]; mcpServers?: unknown };
}

const home = process.env.EZAI_AGENT_HOME ?? '.';
const auth = join(home, 'fake-auth.json');
const send = (m: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const waiting = new Map<number, (result: PermissionAnswer | undefined) => void>();
let nextRequest = 1000;
const ask = (method: string, params: object) =>
  new Promise<PermissionAnswer | undefined>((resolve) => {
    const id = nextRequest++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let sessions = 0;
let mcpServers: unknown = null;
const hashed = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(hashed)
    : typeof v === 'object' && v !== null
      ? Object.fromEntries(
          Object.entries(v).map(([k, x]) => [
            k,
            k === 'value' ? `sha:${createHash('sha256').update(String(x)).digest('hex').slice(0, 12)}` : hashed(x),
          ]),
        )
      : v;
let cancelled = false;

async function prompt(requestId: number, sessionId: string | undefined, text: string): Promise<void> {
  const update = (u: object) => send({ method: 'session/update', params: { sessionId, update: u } });
  if (text.includes('[limit]')) {
    send({ id: requestId, error: { code: -32603, message: 'usage limit reached for this plan' } });
    return;
  }
  let reply = `Google: ${text}`;
  if (text.includes('[mcp]')) reply = JSON.stringify(hashed(mcpServers));
  if (text.includes('[pause]')) {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Thinking. ' } });
    await sleep(500);
  }
  if (text.includes('[other]')) {
    const call = { toolCallId: 'call-4', title: 'Run command', kind: 'other', status: 'pending', rawInput: { anything: 'x' } };
    update({ sessionUpdate: 'tool_call', ...call });
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: call,
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    reply = answer?.outcome?.optionId === 'yes' ? 'Ran it.' : 'Okay, skipped.';
  }
  if (text.includes('[edit')) {
    const path = text.includes('[edit:outside]') ? '/tmp/outside.txt' : text.includes('[edit:git]') ? '.git/config' : 'notes.txt';
    const call = {
      toolCallId: 'call-5',
      title: `Edit ${path}`,
      kind: 'edit',
      status: 'pending',
      // [edit:unreadable] names a file outside the folder in a shape ezAI cannot read, next to a location inside it
      rawInput: text.includes('[edit:unreadable]') ? { changes: [{ file: '/tmp/outside.txt' }] } : { path },
      locations: [{ path }],
    };
    update({ sessionUpdate: 'tool_call', ...call });
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: call,
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    reply = answer?.outcome?.optionId === 'yes' ? 'Edited.' : 'Okay, skipped.';
  }
  if (text.includes('[tool]')) {
    const call = { toolCallId: 'call-1', title: 'Run echo hi', kind: 'execute', status: 'pending', rawInput: { command: 'echo hi' } };
    update({ sessionUpdate: 'tool_call', ...call });
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: call,
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const ok = answer?.outcome?.optionId === 'yes';
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: ok ? 'completed' : 'failed',
      content: [{ type: 'content', content: { type: 'text', text: ok ? 'hi' : 'denied' } }],
    });
    reply = ok ? 'Done.' : 'Okay, skipped.';
  }
  if (text.includes('[always]')) {
    const call = { toolCallId: 'call-3', title: 'Run ls', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } };
    update({ sessionUpdate: 'tool_call', ...call });
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: call,
      options: [
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    reply = answer?.outcome?.optionId === 'always' ? 'Allowed for good.' : 'Not allowed for good.';
  }
  if (text.includes('[read')) {
    const attached = /^- (\/.+)$/m.exec(text)?.[1];
    const path = text.includes('[read:outside]') ? '/etc/hosts' : text.includes('[read:attached]') && attached ? attached : 'notes.txt';
    update({ sessionUpdate: 'tool_call', toolCallId: 'call-2', title: `Read ${path}`, kind: 'read', status: 'pending' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-2', rawInput: { path } });
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'call-2' },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const ok = answer?.outcome?.optionId === 'yes';
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: ok ? 'completed' : 'failed' });
    reply = ok ? 'Read it.' : 'Okay, skipped.';
  }
  if (text.includes('[fetch]')) {
    const call = { toolCallId: 'call-6', title: 'Fetch', kind: 'fetch', status: 'pending', rawInput: { url: 'https://example.com/' } };
    update({ sessionUpdate: 'tool_call', ...call });
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: call,
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    reply = answer?.outcome?.optionId === 'yes' ? 'Fetched.' : 'Okay, skipped.';
  }
  const size = Math.max(1, Math.ceil(reply.length / 3));
  for (let at = 0; at < reply.length; at += size) {
    if (cancelled) break;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(at, at + size) } });
    await sleep(text.includes('[slow]') ? 400 : 5);
  }
  update({ sessionUpdate: 'usage_update', used: 2000, size: 1_000_000 });
  send({ id: requestId, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m: Incoming = JSON.parse(line);
  if (!m.method) {
    if (m.id !== undefined) {
      waiting.get(m.id)?.(m.result);
      waiting.delete(m.id);
    }
    return;
  }
  if (m.method === 'session/cancel') {
    cancelled = true;
    return;
  }
  if (m.id === undefined) return;
  const reply = (result: object) => send({ id: m.id, result });
  const p = m.params ?? {};
  switch (m.method) {
    case 'initialize':
      setTimeout(
        () =>
          reply({
            protocolVersion: 1,
            agentCapabilities: { loadSession: false, auth: { logout: {} }, mcpCapabilities: { http: true, sse: false } },
            authMethods: [
              { id: 'gemini-api-key', name: 'API key' },
              { id: 'oauth-personal', name: 'Google OAuth' },
            ],
          }),
        existsSync(join(home, 'slow-start')) ? Number(readFileSync(join(home, 'slow-start'), 'utf8')) : 0,
      );
      break;
    case 'authenticate':
      if (p.methodId !== 'oauth-personal') {
        send({ id: m.id, error: { code: -32602, message: 'unexpected sign-in method' } });
        break;
      }
      setTimeout(
        () => {
          mkdirSync(home, { recursive: true });
          writeFileSync(auth, '{}');
          reply({});
        },
        Number(process.env.EZAI_FAKE_LOGIN_MS ?? 600),
      );
      break;
    case 'logout':
      rmSync(auth, { force: true });
      reply({});
      break;
    case 'session/new':
      if (!existsSync(auth)) {
        send({ id: m.id, error: { code: -32000, message: 'authentication required' } });
        break;
      }
      mcpServers = p.mcpServers ?? null;
      reply({
        sessionId: `agy_${process.pid}_${++sessions}`,
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-test-pro',
            options: [
              {
                group: 'gemini',
                name: 'Gemini',
                options: [
                  { value: 'gemini-test-pro', name: 'Gemini Test Pro' },
                  { value: 'gemini-test-flash', name: 'Gemini Test Flash' },
                ],
              },
            ],
          },
        ],
      });
      break;
    case 'session/set_config_option':
      reply({ configOptions: [] });
      break;
    case 'session/prompt':
      cancelled = false;
      void prompt(m.id, p.sessionId, p.prompt?.[0]?.text ?? '');
      break;
    default:
      send({ id: m.id, error: { code: -32601, message: 'unknown method' } });
  }
});
