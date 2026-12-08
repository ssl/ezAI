// An `agy acp` whose messages have the wrong shapes. A folder called `no-session` gets a session/new answer without an id; [garbage] sends broken updates before a normal answer.
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

const send = (m: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const sessionId = 'sess_stub';
const update = (u: unknown) => send({ method: 'session/update', params: { sessionId, update: u } });
const say = (text: unknown) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

/** Our own requests to ezAI that still wait for their answer, by id. */
const asked = new Map<number, (answer: Record<string, unknown>) => void>();

function promptOf(params: Record<string, unknown>): string {
  const first = Array.isArray(params.prompt) ? params.prompt[0] : null;
  return isRecord(first) && typeof first.text === 'string' ? first.text : '';
}

function garbage(done: () => void): void {
  send({ method: 'session/update', params: 7 });
  update('nothing');
  update({ sessionUpdate: 'agent_message_chunk', content: 'not an object' });
  say(5);
  update({ sessionUpdate: 'tool_call', title: 'a call without an id' });
  update({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-1',
    title: 7,
    kind: ['x'],
    status: 'completed',
    content: 'not a list',
    rawOutput: { n: 1 },
  });
  update({ sessionUpdate: 'usage_update', used: 'many', size: 'big' });
  asked.set(900, (answer) => {
    const outcome = isRecord(answer.result) && isRecord(answer.result.outcome) ? answer.result.outcome.outcome : 'no outcome';
    say(`still here (${String(outcome)})`);
    done();
  });
  send({ id: 900, method: 'session/request_permission', params: { sessionId, toolCall: 'call-1', options: 'none' } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m: unknown = JSON.parse(line);
  if (!isRecord(m)) return;
  if (typeof m.method !== 'string') {
    if (typeof m.id === 'number') asked.get(m.id)?.(m);
    return;
  }
  if (m.id === undefined) return;
  const params = isRecord(m.params) ? m.params : {};
  const reply = (result: unknown) => send({ id: m.id, result });
  switch (m.method) {
    case 'initialize':
      reply({ protocolVersion: 1, authMethods: 'none', agentCapabilities: { loadSession: 1, sessionCapabilities: 'all', auth: null } });
      break;
    case 'session/new': {
      const models = {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: 3,
        options: [7, { value: 9 }, { value: 'gem-1', name: 4 }, { options: [{ value: 'gem-2', name: 'Gem 2' }, 'x'] }],
      };
      const configOptions = [7, { id: 5, category: 'model', type: 'select' }, models];
      reply(basename(String(params.cwd)) === 'no-session' ? { sessionId: 12, configOptions } : { sessionId, configOptions });
      break;
    }
    case 'session/prompt': {
      const done = () => reply(7);
      if (promptOf(params).includes('[garbage]')) garbage(done);
      else {
        say('ok');
        done();
      }
      break;
    }
    default:
      send({ id: m.id, error: { code: -32601, message: 'unknown method' } });
  }
});
