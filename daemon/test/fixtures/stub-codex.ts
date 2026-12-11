// A `codex app-server` that misbehaves: [limit], [role], [hang], [garbage] and [no-turn] in the prompt, and a folder called `no-thread` gets no thread.
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

const send = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
const notify = (method: string, params: unknown) => send({ method, params });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const threadId = 'thr_stub';
let turns = 0;

function promptOf(params: unknown): string {
  const input = isRecord(params) && Array.isArray(params.input) ? params.input[0] : null;
  return isRecord(input) && typeof input.text === 'string' ? input.text : '';
}

function runTurn(turnId: string, text: string): void {
  if (text.includes('[hang]')) return;
  if (text.includes('[limit]')) {
    const error = { message: 'You hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' };
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'failed', error } });
    return;
  }
  if (text.includes('[role]')) {
    // vLLM 0.19's answer to Codex's developer message, as Codex reports it
    const error = { message: 'unexpected status 400 Bad Request: {"error":{"message":"Unexpected message role.","code":400}}' };
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'failed', error } });
    return;
  }
  let reply = 'ok';
  if (text.includes('[garbage]')) {
    reply = 'still here';
    const broken = { id: 'chg-1', type: 'fileChange', status: 7, changes: 'not a list', exitCode: 'x' };
    notify('item/agentMessage/delta', { delta: 5 });
    notify('item/started', { item: broken });
    notify('item/completed', { item: broken });
    notify('item/completed', 7);
    notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 'many' }, modelContextWindow: 'big' } });
    notify('account/rateLimits/updated', { rateLimits: { primary: 'full' } });
    notify('error', 'broken');
  }
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: reply } });
  notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m: unknown = JSON.parse(line);
  if (!isRecord(m) || typeof m.method !== 'string' || m.id === undefined) return;
  const reply = (result: object) => send({ id: m.id, result });
  const params = isRecord(m.params) ? m.params : {};
  switch (m.method) {
    case 'initialize':
      reply({ userAgent: 'stub-codex' });
      break;
    case 'thread/start':
      reply(basename(String(params.cwd)) === 'no-thread' ? { thread: 'gone' } : { thread: { id: threadId } });
      break;
    case 'turn/start': {
      if (promptOf(m.params).includes('[no-turn]')) {
        reply({ turn: 7 });
        break;
      }
      const turnId = `turn_${++turns}`;
      reply({ turn: { id: turnId, status: 'inProgress' } });
      runTurn(turnId, promptOf(m.params));
      break;
    }
    case 'turn/interrupt':
      reply({});
      notify('turn/completed', { threadId, turn: { id: `turn_${turns}`, status: 'interrupted' } });
      break;
    case 'account/rateLimits/read':
      reply({ rateLimits: null });
      break;
    default:
      send({ id: m.id, error: { code: -32601, message: 'unknown method' } });
  }
});
