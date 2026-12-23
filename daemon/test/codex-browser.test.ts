// The side browser for Codex: a loopback MCP server per session (sessions/browser-http.ts), named in the thread's config.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import { CODEX_BROWSER_AUTH, codexBrowserConfig } from '../src/lib/codex-config.ts';
import { type BrowserHttp, serveBrowserMcp } from '../src/sessions/browser-http.ts';
import type { ToolResult } from '../src/sessions/browser-tools.ts';
import { connect, partText, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines, within } from './helpers.ts';

useFakeEngines();
process.env.EZAI_FAKE_LOGIN_MS = '50';

const PICTURE: ToolResult = { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }] };

async function rpc(s: BrowserHttp, method: string, params: object = {}, headers: Record<string, string> = {}) {
  const res = await fetch(s.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: s.authorization, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}

async function serving(
  images: boolean,
  call: (name: string, args: unknown) => Promise<ToolResult>,
  run: (s: BrowserHttp) => Promise<void>,
) {
  const s = await serveBrowserMcp(call, { images });
  try {
    await run(s);
  } finally {
    s.close();
  }
}

test('the browser server answers only the engine: its token, no web page, POST on /mcp', async () => {
  await serving(
    false,
    async () => ({ content: [] }),
    async (s) => {
      assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      assert.match(s.authorization, /^Bearer [\w-]{43}$/);
      assert.equal((await rpc(s, 'ping', {}, { authorization: '' })).status, 401);
      assert.equal((await rpc(s, 'ping', {}, { authorization: `${s.authorization}x` })).status, 401);
      assert.equal((await rpc(s, 'ping', {}, { origin: 'https://evil.example' })).status, 401, 'a page in a browser sends an Origin');
      assert.equal((await fetch(s.url, { headers: { authorization: s.authorization } })).status, 405, 'no stream to GET');
      assert.equal(
        (await fetch(s.url.replace('/mcp', '/other'), { method: 'POST', headers: { authorization: s.authorization } })).status,
        404,
      );
      const note = await fetch(s.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: s.authorization },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      assert.equal(note.status, 202);
      const bad = await fetch(s.url, { method: 'POST', headers: { authorization: s.authorization }, body: '{' });
      assert.equal(bad.status, 400);
      assert.deepEqual((await rpc(s, 'ping')).body, { jsonrpc: '2.0', id: 7, result: {} });
    },
  );
});

test('initialize and tools/list: the tools of the side browser, screenshot only for a model that takes pictures', async () => {
  await serving(
    false,
    async () => ({ content: [] }),
    async (s) => {
      const init = (await rpc(s, 'initialize', { protocolVersion: '2025-03-26' })).body.result;
      assert.equal(init.protocolVersion, '2025-03-26');
      assert.equal(init.serverInfo.name, 'browser');
      assert.deepEqual(init.capabilities, { tools: {} });
      assert.equal((await rpc(s, 'initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-06-18');
      const tools: Array<{ name: string; inputSchema: { type: string; required?: string[] } }> = (await rpc(s, 'tools/list')).body.result
        .tools;
      const names = tools.map((t) => t.name);
      assert.ok(names.includes('navigate') && names.includes('snapshot') && names.includes('tabs'));
      assert.ok(!names.includes('screenshot'), 'a text model gets no screenshot');
      const nav = tools.find((t) => t.name === 'navigate');
      assert.equal(nav?.inputSchema.type, 'object');
      assert.deepEqual(nav?.inputSchema.required, ['url']);
      assert.ok(!('$schema' in (nav?.inputSchema ?? {})));
      assert.equal((await rpc(s, 'nope')).body.error.code, -32601);
    },
  );
  await serving(
    true,
    async () => ({ content: [] }),
    async (s) => {
      const names = (await rpc(s, 'tools/list')).body.result.tools.map((t: { name: string }) => t.name);
      assert.ok(names.includes('screenshot'));
    },
  );
});

test('tools/call runs the tool and hands back its result; a failure is an error result, pictures only for a model that takes them', async () => {
  const calls: Array<[string, unknown]> = [];
  const call = async (name: string, args: unknown): Promise<ToolResult> => {
    calls.push([name, args]);
    if (name === 'click') throw new Error('no such element');
    if (name === 'wait') return { content: [{ type: 'text', text: 'before' }, ...PICTURE.content] };
    return { content: [{ type: 'text', text: `did ${name}` }] };
  };
  await serving(false, call, async (s) => {
    const nav = (await rpc(s, 'tools/call', { name: 'navigate', arguments: { url: 'example.com' } })).body.result;
    assert.deepEqual(nav, { content: [{ type: 'text', text: 'did navigate' }] });
    assert.deepEqual(calls.at(-1), ['navigate', { url: 'example.com' }]);
    await rpc(s, 'tools/call', { name: 'tabs' });
    assert.deepEqual(calls.at(-1), ['tabs', {}], 'no arguments are none');
    const failed = (await rpc(s, 'tools/call', { name: 'click', arguments: { text: 'Go' } })).body.result;
    assert.deepEqual(failed, { content: [{ type: 'text', text: 'no such element' }], isError: true });
    const pic = (await rpc(s, 'tools/call', { name: 'wait', arguments: { ms: 1 } })).body.result;
    assert.equal(pic.content[0].text, 'before');
    assert.equal(pic.content[1].type, 'text');
    assert.match(pic.content[1].text, /does not take images/);
    const before = calls.length;
    assert.equal((await rpc(s, 'tools/call', { name: 'screenshot' })).body.error.code, -32602, 'not offered, so not run');
    assert.equal((await rpc(s, 'tools/call', { name: 'evaluate' })).body.error.code, -32602);
    assert.equal(calls.length, before);
  });
  await serving(true, call, async (s) => {
    const pic = (await rpc(s, 'tools/call', { name: 'wait', arguments: { ms: 1 } })).body.result;
    assert.deepEqual(pic.content[1], PICTURE.content[0]);
  });
});

test('a closed browser server takes no more requests', async () => {
  const s = await serveBrowserMcp(async () => ({ content: [] }), { images: false });
  s.close();
  await assert.rejects(rpc(s, 'ping'));
});

test('Codex config: the browser server of one thread, its header from a variable, every call approved by ezAI', () => {
  assert.deepEqual(codexBrowserConfig('http://127.0.0.1:1/mcp'), {
    'mcp_servers.browser': {
      url: 'http://127.0.0.1:1/mcp',
      env_http_headers: { Authorization: CODEX_BROWSER_AUTH },
      default_tools_approval_mode: 'prompt',
      tool_timeout_sec: 120,
    },
  });
});

const lastText = (messages: SessionMessage[]) =>
  partText(
    messages
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text')
      .at(-1),
  );
async function done(t: TestDaemon, sid: string) {
  assert.equal((await within(t.app.service('sessions').wait(sid), 15_000, `turn of ${sid}`)).status, 'idle');
}
async function reply(t: TestDaemon, c: TestClient, sid: string, prompt: string): Promise<string> {
  await c.request('sessions.send', { id: sid, prompt });
  await done(t, sid);
  return lastText((await c.request('sessions.get', { id: sid })).messages);
}

test('a Codex code session reaches its side browser: tabs runs unasked, navigate waits for the user, none without the browser', async () => {
  const t = await startTestDaemon();
  const c = await connect(t);
  try {
    const p = await c.request('profiles.add', { type: 'chatgpt', label: 'ChatGPT' });
    await c.request('profiles.login', { id: p.id });
    await c.waitEvent('profiles.login', (e) => e.id === p.id && e.ok);

    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'hi' });
    await done(t, s.id);
    const first = JSON.parse(await reply(t, c, s.id, '[browser]'));
    assert.equal(first.init, 200, 'Codex connects with the header from its env');
    assert.ok(first.tools.includes('navigate') && first.tools.includes('tabs'));
    assert.deepEqual(first.keys, ['default_tools_approval_mode', 'env_http_headers', 'tool_timeout_sec', 'url']);
    assert.equal(first.approved, true, 'a tool that only looks needs no answer');
    assert.match(first.text, /No tabs open yet/);

    const asked = c.waitEvent('session.approval', (e) => e.sid === s.id);
    await c.request('sessions.send', { id: s.id, prompt: '[browser] [browser:navigate]' });
    const ap = await asked;
    assert.equal(ap.tool, 'mcp__browser__navigate');
    assert.deepEqual(ap.input, { url: 'https://example.com' });
    await c.request('sessions.approve', { id: s.id, aid: ap.aid, allow: false });
    await done(t, s.id);
    const denied = JSON.parse(lastText((await c.request('sessions.get', { id: s.id })).messages));
    assert.equal(denied.approved, false);

    const toml = JSON.parse(await reply(t, c, s.id, '[mcpconfig]')).toml ?? '';
    assert.ok(!toml.includes('browser') && !toml.includes('Bearer'), "the browser stays out of the account's config.toml");

    const off = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: '[browser]', browser: false });
    await done(t, off.id);
    assert.equal(lastText((await c.request('sessions.get', { id: off.id })).messages), 'no browser');
  } finally {
    c.close();
    await t.stop();
  }
});
