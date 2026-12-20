// The relay between Codex and a server that takes no namespace tools (sessions/codex-relay.ts).
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test from 'node:test';
import { flattenRequest, serveCodexRelay, sseRewriter, unflatten } from '../src/sessions/codex-relay.ts';

const NAMESPACE = {
  type: 'namespace',
  name: 'mcp__browser',
  description: 'Side browser',
  tools: [
    { type: 'function', name: 'navigate', parameters: { type: 'object' } },
    { type: 'function', name: 'snapshot', parameters: { type: 'object' } },
  ],
};

test('a namespace becomes plain functions, earlier calls are renamed, and a call comes back with its namespace', () => {
  const plain = { type: 'function', name: 'shell', parameters: {} };
  const { body, names } = flattenRequest(
    JSON.stringify({
      tools: [plain, NAMESPACE],
      input: [{ type: 'function_call', call_id: 'c0', name: 'snapshot', namespace: 'mcp__browser', arguments: '{}' }],
    }),
  );
  const j = JSON.parse(body);
  assert.deepEqual(
    j.tools.map((t: { type: string; name: string }) => `${t.type}:${t.name}`),
    ['function:shell', 'function:mcp__browser__navigate', 'function:mcp__browser__snapshot'],
  );
  assert.deepEqual(j.input[0], { type: 'function_call', call_id: 'c0', name: 'mcp__browser__snapshot', arguments: '{}' });
  assert.deepEqual(unflatten({ item: { type: 'function_call', name: 'mcp__browser__navigate', arguments: '{}' } }, names), {
    item: { type: 'function_call', name: 'navigate', namespace: 'mcp__browser', arguments: '{}' },
  });
  // a call of a tool that was never a namespace, and a body without tools, stay as they are
  assert.deepEqual(unflatten({ type: 'function_call', name: 'shell' }, names), { type: 'function_call', name: 'shell' });
  const none = JSON.stringify({ input: 'hi' });
  assert.equal(flattenRequest(none).body, none);
  assert.equal(flattenRequest('not json').body, 'not json');
});

test('a stream is rewritten line by line, also when a line comes in pieces', () => {
  const { names } = flattenRequest(JSON.stringify({ tools: [NAMESPACE] }));
  const rw = sseRewriter(names);
  const event = JSON.stringify({
    type: 'response.output_item.done',
    item: { type: 'function_call', name: 'mcp__browser__navigate', arguments: '{}' },
  });
  const text = `event: response.output_item.done\ndata: ${event}\n\n`;
  const out = rw.push(text.slice(0, 40)) + rw.push(text.slice(40)) + rw.end();
  const data = JSON.parse(must(out.split('\n').find((l) => l.startsWith('data: '))).slice(6));
  assert.deepEqual(data.item, { type: 'function_call', name: 'navigate', namespace: 'mcp__browser', arguments: '{}' });
  assert.ok(out.startsWith('event: response.output_item.done\n'));
});

function must<T>(v: T | undefined): T {
  assert.ok(v !== undefined);
  return v;
}

/** A server that records what reached it and answers with `answer`. */
async function upstream(answer: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const seen: { path: string; auth?: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', auth: req.headers.authorization, body });
      answer(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/v1`;
  return { url, seen, close: () => new Promise((r) => server.close(r)) };
}

test('the relay streams the answer back with the calls renamed, and passes the key on', async () => {
  const up = await upstream((_req, _body, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const item = { type: 'function_call', name: 'mcp__browser__navigate', arguments: '{}' };
    res.write(`data: ${JSON.stringify({ type: 'response.output_item.added', item }).slice(0, 30)}`);
    setTimeout(() => res.end(`${JSON.stringify({ type: 'response.output_item.added', item }).slice(30)}\n\n`), 20);
  });
  const relay = await serveCodexRelay(up.url);
  try {
    const res = await fetch(`${relay.url}/responses?x=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test' },
      body: JSON.stringify({ tools: [NAMESPACE], stream: true }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text.trim().slice(6)).item, {
      type: 'function_call',
      name: 'navigate',
      namespace: 'mcp__browser',
      arguments: '{}',
    });
    const got = must(up.seen[0]);
    assert.equal(got.path, '/v1/responses?x=1');
    assert.equal(got.auth, 'Bearer sk-test');
    assert.deepEqual(
      JSON.parse(got.body).tools.map((t: { name: string }) => t.name),
      ['mcp__browser__navigate', 'mcp__browser__snapshot'],
    );
  } finally {
    relay.close();
    await up.close();
  }
});

test('the relay answers only under its own path, never a web page, and follows no redirect', async () => {
  const up = await upstream((req, _body, res) => {
    if (req.url?.endsWith('/models')) res.writeHead(302, { location: 'https://elsewhere.example/' }).end();
    else res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
  });
  const relay = await serveCodexRelay(up.url);
  try {
    const root = new URL(relay.url).origin;
    assert.equal((await fetch(`${root}/v1/models`)).status, 404);
    assert.equal((await fetch(`${root}/x${new URL(relay.url).pathname}/models`)).status, 404);
    assert.equal((await fetch(`${relay.url}/models`, { headers: { origin: 'https://evil.example' } })).status, 403);
    const redirect = await fetch(`${relay.url}/models`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(up.seen.length, 1);
    assert.equal((await fetch(`${relay.url}/other`)).status, 200);
  } finally {
    relay.close();
    await up.close();
  }
  // once closed, nothing listens there any more
  await assert.rejects(fetch(`${relay.url}/models`));
});

test('a server that cannot be reached is a 502 with a message, not a hang', async () => {
  const up = await upstream(() => {});
  await up.close();
  const relay = await serveCodexRelay(up.url);
  try {
    const res = await fetch(`${relay.url}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 502);
    assert.match(await res.text(), /could not be reached/);
  } finally {
    relay.close();
  }
});
