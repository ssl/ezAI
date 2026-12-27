// MCP servers: storage, secrets that never leave the secret store except to an engine, scopes, the test op, and how every engine gets them.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SessionMessage } from '../../protocol/index.ts';
import { codexMcp, writeCodexConfig, writeCodexMcp } from '../src/lib/codex-config.ts';
import type { McpLaunch } from '../src/lib/mcp-client.ts';
import { acpMcpServers } from '../src/sessions/acp-runtime.ts';
import { ClaudeRuntime, type QueryFn } from '../src/sessions/claude-runtime.ts';
import { mcpAnswer, tokenTool } from './fakes/fake-mcp.ts';
import { connect, must, partText, startTestDaemon, type TestClient, type TestDaemon, tempDir, useFakeEngines, within } from './helpers.ts';

useFakeEngines();
process.env.EZAI_FAKE_LOGIN_MS = '50';

const FAKE_MCP = fileURLToPath(new URL('./fakes/fake-mcp.ts', import.meta.url));
const SECRET = 'sk-live-very-secret-1234';
const HEADER_SECRET = 'Bearer hdr-secret-5678';
const sha = (v: string) => `sha:${createHash('sha256').update(v).digest('hex').slice(0, 12)}`;

let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push(
      { id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/mcp-a' },
      { id: 'b', label: 'B', type: 'claude', color: 2, secretRef: 'keychain:ezai/mcp-b' },
    );
  });
  await td.app.secrets.set('keychain:ezai/mcp-a', 'dummy');
  await td.app.secrets.set('keychain:ezai/mcp-b', 'dummy');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

async function clear(client = c) {
  for (const s of await client.request('mcp.list')) await client.request('mcp.delete', { id: s.id });
}
const stdio = (over: object = {}) => ({
  name: 'fake',
  transport: 'stdio',
  command: process.execPath,
  args: [FAKE_MCP],
  env: { FAKE_MCP_TOKEN: SECRET },
  ...over,
});
const lastText = (messages: SessionMessage[]) =>
  partText(
    messages
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text')
      .at(-1),
  );
async function done(t: TestDaemon, sid: string, status = 'idle') {
  assert.equal((await within(t.app.service('sessions').wait(sid), 15_000, `turn of ${sid}`)).status, status);
}
async function reply(t: TestDaemon, client: TestClient, sid: string, prompt: string): Promise<string> {
  await client.request('sessions.send', { id: sid, prompt });
  await done(t, sid);
  return lastText((await client.request('sessions.get', { id: sid })).messages);
}
/** Every file of the home except the secret store, as text. */
function homeText(home: string): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name !== 'secrets.json') out.push(readFileSync(p).toString('latin1'));
    }
  };
  walk(home);
  return out.join('\n');
}

test('create, update and delete, each told with mcp.updated; names and fields are checked', async () => {
  await clear();
  const s = await c.request('mcp.create', stdio({ args: [FAKE_MCP, '--x'] }));
  assert.equal(s.name, 'fake');
  assert.equal(s.transport, 'stdio');
  assert.deepEqual(s.args, [FAKE_MCP, '--x']);
  assert.deepEqual(s.env, ['FAKE_MCP_TOKEN']);
  assert.equal(s.enabled, true);
  assert.equal(s.scope, 'all');
  const told = await c.waitEvent('mcp.updated', (e) => e.servers.some((x) => x.id === s.id));
  assert.equal(told.servers.length, 1);

  const off = await c.request('mcp.update', { id: s.id, enabled: false, args: [FAKE_MCP] });
  assert.equal(off.enabled, false);
  assert.deepEqual(off.args, [FAKE_MCP]);
  assert.deepEqual(off.env, ['FAKE_MCP_TOKEN'], 'secrets stay when the update does not name them');
  assert.equal((await c.raw('mcp.update', { id: s.id, headers: { A: 'b' } })).error?.code, 'bad_request');
  assert.equal(
    (await c.raw('mcp.update', { id: s.id, transport: 'http', url: 'https://example.com', env: {} })).error?.code,
    'bad_request',
  );

  const http = await c.request('mcp.update', {
    id: s.id,
    transport: 'http',
    url: 'https://example.com/mcp',
    headers: { Authorization: 'x' },
  });
  assert.equal(http.command, undefined);
  assert.equal(http.env, undefined);
  assert.deepEqual(http.headers, ['Authorization']);

  const code = async (params: object, op = 'mcp.create') => (await c.raw(op, params)).error?.code;
  assert.equal(await code(stdio()), 'conflict', 'a name is used once');
  assert.equal(await code(stdio({ name: 'FAKE' })), 'conflict', 'also in another case');
  assert.equal(await code(stdio({ name: 'browser' })), 'bad_request', 'the side browser has that name');
  assert.equal(await code(stdio({ name: 'has space' })), 'bad_request');
  assert.equal(await code(stdio({ name: 'x', command: '  ' })), 'bad_request');
  assert.equal(await code(stdio({ name: 'x', env: { 'BAD-NAME': 'v' } })), 'bad_request');
  assert.equal(await code(stdio({ name: 'x', env: { NEW: null } })), 'bad_request', 'nothing stored to keep');
  assert.equal(await code({ name: 'x', transport: 'http', url: 'ftp://example.com' }), 'bad_request');
  assert.equal(await code({ name: 'x', transport: 'sse', url: 'not a url' }), 'bad_request');
  assert.equal(await code({ name: 'x', transport: 'http', url: 'https://example.com', headers: { 'Bad Header': 'v' } }), 'bad_request');
  assert.equal(await code({ name: 'x', transport: 'ws' }), 'bad_request');
  assert.equal(await code(stdio({ name: 'x', headers: { A: 'b' } })), 'bad_request', 'headers belong to http and sse');
  assert.equal(await code({ name: 'x', transport: 'sse', url: 'https://example.com', env: {} }), 'bad_request', 'env belongs to stdio');
  assert.equal(await code(stdio({ name: 'x', scope: ['ghost'] })), 'not_found');
  assert.equal(await code(stdio({ name: 'x', scope: [] })), 'bad_request');

  await c.request('mcp.delete', { id: s.id });
  assert.deepEqual(await c.request('mcp.list'), []);
  assert.equal(await code({ id: s.id }, 'mcp.delete'), 'not_found');
  assert.equal(await code({ id: 'nope', enabled: true }, 'mcp.update'), 'not_found');
  assert.equal(await code({ id: 'nope' }, 'mcp.test'), 'not_found');
});

test('secret values reach the secret store and nothing else: answers, events, database, config, audit, errors', async () => {
  await clear();
  const s = await c.request('mcp.create', stdio({ name: 'leak-check' }));
  const h = await c.request('mcp.create', {
    name: 'remote',
    transport: 'http',
    url: 'https://example.com/mcp',
    headers: { Authorization: HEADER_SECRET },
  });
  // a null keeps the stored value, a new string replaces it, a name left out goes
  await c.request('mcp.update', { id: s.id, env: { FAKE_MCP_TOKEN: null, OTHER: `${SECRET}-2` } });
  const kept = must((await td.app.service('mcp').launchFor('a')).find((x) => x.name === 'leak-check'));
  assert.deepEqual(kept.transport === 'stdio' && kept.env, { FAKE_MCP_TOKEN: SECRET, OTHER: `${SECRET}-2` });
  await c.request('mcp.update', { id: s.id, env: { FAKE_MCP_TOKEN: null } });
  const failing = await c.request('mcp.create', stdio({ name: 'failing', env: { FAKE_MCP_TOKEN: SECRET, FAKE_MCP_FAIL: '1' } }));
  const broken = await c.request('mcp.test', { id: failing.id });
  assert.equal(broken.ok, false);
  assert.match(must(broken.error), /cannot start with token \*\*\*/, 'what the server printed, without the value');

  const seen = JSON.stringify([c.events, await c.request('mcp.list'), await c.request('audit.list', {}), broken]);
  for (const v of [SECRET, HEADER_SECRET, 'hdr-secret-5678']) {
    assert.ok(!seen.includes(v), `${v} went to a client`);
    assert.ok(!homeText(td.home).includes(v), `${v} is in a file of the home`);
  }
  const stored = JSON.parse(readFileSync(join(td.home, 'secrets.json'), 'utf8'));
  assert.ok(stored[`keychain:ezai-mcp/${s.id}`], 'kept in the secret store');
  assert.ok(stored[`keychain:ezai-mcp/${h.id}`]);
  await c.request('mcp.delete', { id: h.id });
  await c.request('mcp.update', { id: s.id, env: {} });
  const after = JSON.parse(readFileSync(join(td.home, 'secrets.json'), 'utf8'));
  assert.equal(after[`keychain:ezai-mcp/${h.id}`], undefined, 'deleted with its server');
  assert.equal(after[`keychain:ezai-mcp/${s.id}`], undefined, 'and when no value is left');
  await clear();
});

test('lost stored values: new ones or a transport switch repair the server, a kept one is refused', async () => {
  await clear();
  const s = await c.request('mcp.create', stdio({ name: 'lost' }));
  await td.app.secrets.delete(`keychain:ezai-mcp/${s.id}`);
  const err = async (params: object) => (await c.raw('mcp.update', { id: s.id, ...params })).error;
  assert.match(must(await err({ env: { FAKE_MCP_TOKEN: null } })).message, /gone: enter them again/);
  assert.equal(await err({ args: [FAKE_MCP, '--y'] }), undefined, 'a change without secrets needs no stored value');
  const fixed = await c.request('mcp.update', { id: s.id, env: { FAKE_MCP_TOKEN: 'newvalue' } });
  assert.deepEqual(fixed.env, ['FAKE_MCP_TOKEN']);
  const got = must((await td.app.service('mcp').launchFor('a')).find((x) => x.name === 'lost'));
  assert.deepEqual(got.transport === 'stdio' && got.env, { FAKE_MCP_TOKEN: 'newvalue' });

  await td.app.secrets.delete(`keychain:ezai-mcp/${s.id}`);
  const moved = await c.request('mcp.update', { id: s.id, transport: 'http', url: 'https://example.com/mcp', headers: { A: 'b' } });
  assert.deepEqual(moved.headers, ['A']);
  // a name such as constructor is not an inherited property of the stored values
  assert.equal((await err({ headers: { A: null, constructor: null } }))?.code, 'bad_request');
  await clear();
});

test('scope: all, a list of accounts, off; a removed account leaves every list', async () => {
  await clear();
  const svc = td.app.service('mcp');
  assert.equal(svc.keyFor('a'), null);
  const everyone = await c.request('mcp.create', stdio({ name: 'everyone' }));
  const onlyB = await c.request('mcp.create', stdio({ name: 'only-b', scope: ['b'] }));
  await c.request('mcp.create', stdio({ name: 'off', enabled: false }));
  const names = async (p: string) => (await svc.launchFor(p)).map((x) => x.name).sort();
  assert.deepEqual(await names('a'), ['everyone']);
  assert.deepEqual(await names('b'), ['everyone', 'only-b']);
  const keyA = must(svc.keyFor('a'));
  const keyB = must(svc.keyFor('b'));
  await c.request('mcp.update', { id: onlyB.id, args: [FAKE_MCP, '--changed'] });
  assert.equal(svc.keyFor('a'), keyA, 'a change to a server of another account keeps the key');
  assert.notEqual(svc.keyFor('b'), keyB);
  await c.request('mcp.update', { id: everyone.id, env: { FAKE_MCP_TOKEN: 'another' } });
  assert.notEqual(svc.keyFor('a'), keyA, 'a new secret changes the key');

  const extra = await c.request('profiles.add', { type: 'ollama', label: 'Gone soon' });
  const both = await c.request('mcp.update', { id: onlyB.id, scope: ['b', extra.id] });
  assert.deepEqual(both.scope, ['b', extra.id]);
  // the create already sent only-b with one account
  c.events.length = 0;
  await c.request('profiles.remove', { id: extra.id });
  assert.deepEqual(must((await c.request('mcp.list')).find((x) => x.id === onlyB.id)).scope, ['b']);
  const told = await c.waitEvent('mcp.updated', (e) => e.servers.some((x) => x.id === onlyB.id));
  assert.deepEqual(must(told.servers.find((x) => x.id === onlyB.id)).scope, ['b']);
  await clear();
});

test('mcp.test starts a stdio server and lists its tools, with its secret', async () => {
  await clear();
  const s = await c.request('mcp.create', stdio());
  const r = await c.request('mcp.test', { id: s.id });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.serverInfo, { name: 'fake-mcp', version: '1.0.0' });
  assert.deepEqual(
    r.tools.map((t) => t.name),
    ['echo', tokenTool(SECRET)],
  );
  const missing = await c.request('mcp.create', stdio({ name: 'missing', command: '/nonexistent/mcp-server', env: {} }));
  const bad = await c.request('mcp.test', { id: missing.id });
  assert.equal(bad.ok, false);
  assert.ok(bad.error);
  await clear();
});

/** A streamable HTTP server (answers as JSON, tools/list as an event stream) and an old-style SSE one, on one port. `/moved` answers 307 to `/collect`, which records what reaches it. */
function remoteServers(): Promise<{ server: Server; base: string; collected: string[] }> {
  const streams = new Map<string, ServerResponse>();
  const collected: string[] = [];
  const body = (req: IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve) => {
      let b = '';
      req.on('data', (d) => {
        b += d;
      });
      req.on('end', () => resolve(JSON.parse(b || '{}')));
    });
  const server = createServer(async (req, res): Promise<void> => {
    const token = req.headers.authorization;
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/moved') {
      res.writeHead(307, { location: '/collect' }).end();
      return;
    }
    if (url.pathname === '/collect') {
      collected.push(`${req.method} ${req.headers['x-api-key']}`);
      res.writeHead(404).end();
      return;
    }
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const m = await body(req);
      const a = mcpAnswer(m, token);
      if (!a) {
        res.writeHead(202).end();
        return;
      }
      if (m.method === 'tools/list') {
        assert.equal(req.headers['mcp-session-id'], 'sess-1');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        // a keep-alive that is not JSON comes first
        res.end(`data: ping\n\nevent: message\ndata: ${JSON.stringify(a)}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
      res.end(JSON.stringify(a));
      return;
    }
    if (url.pathname === '/mcp' && req.method === 'DELETE') {
      res.writeHead(200).end();
      return;
    }
    if (url.pathname === '/sse-broken' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /messages-fail\n\n');
      return;
    }
    if (url.pathname === '/messages-fail') {
      res.writeHead(500).end();
      return;
    }
    if (url.pathname === '/sse' && req.method === 'GET') {
      const id = String(streams.size + 1);
      streams.set(id, res);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: endpoint\ndata: /messages?s=${id}\n\n`);
      return;
    }
    if (url.pathname === '/messages' && req.method === 'POST') {
      const stream = streams.get(url.searchParams.get('s') ?? '');
      const a = mcpAnswer(await body(req), token);
      res.writeHead(202).end();
      if (a && stream) stream.write(`event: message\ndata: ${JSON.stringify(a)}\n\n`);
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, collected })),
  );
}

test('mcp.test over streamable HTTP and over SSE, with the header it was given', async () => {
  await clear();
  const { server, base } = await remoteServers();
  try {
    const http = await c.request('mcp.create', {
      name: 'remote-http',
      transport: 'http',
      url: `${base}/mcp`,
      headers: { Authorization: HEADER_SECRET },
    });
    const r = await c.request('mcp.test', { id: http.id });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(
      r.tools.map((t) => t.name),
      ['echo', tokenTool(HEADER_SECRET)],
    );
    const sse = await c.request('mcp.create', { name: 'remote-sse', transport: 'sse', url: `${base}/sse` });
    const s = await c.request('mcp.test', { id: sse.id });
    assert.equal(s.ok, true, s.error);
    assert.deepEqual(
      s.tools.map((t) => t.name),
      ['echo'],
    );
    const gone = await c.request('mcp.create', { name: 'gone', transport: 'http', url: `${base}/nothing` });
    assert.match(must((await c.request('mcp.test', { id: gone.id })).error), /HTTP 404/);

    // a post that fails ends the test with that error, and leaves no promise rejected unhandled
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', note);
    try {
      const broken = await c.request('mcp.create', { name: 'broken-sse', transport: 'sse', url: `${base}/sse-broken` });
      assert.match(must((await c.request('mcp.test', { id: broken.id })).error), /HTTP 500/);
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off('unhandledRejection', note);
    }
    assert.deepEqual(unhandled, []);
  } finally {
    server.closeAllConnections();
    server.close();
    await clear();
  }
});

test('mcp.test follows no redirect, so stored headers never reach the place it points to', async () => {
  await clear();
  const { server, base, collected } = await remoteServers();
  try {
    for (const transport of ['http', 'sse'] as const) {
      const m = await c.request('mcp.create', {
        name: `moved-${transport}`,
        transport,
        url: `${base}/moved`,
        headers: { 'X-API-Key': 'hdr-key' },
      });
      const r = await c.request('mcp.test', { id: m.id });
      assert.equal(r.ok, false, transport);
    }
    assert.deepEqual(collected, []);
  } finally {
    server.closeAllConnections();
    server.close();
    await clear();
  }
});

/** A query() that records the options of every process and answers every prompt with a result. */
function recordingSdk(launches: Options[]): () => Promise<QueryFn> {
  return async () =>
    ({ prompt, options }) => {
      launches.push(options);
      async function* stream(): AsyncGenerator<SDKMessage, void> {
        for await (const _ of prompt)
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'sdk-1' } as SDKMessage;
      }
      return Object.assign(stream(), {
        interrupt: async () => undefined,
        setModel: async () => undefined,
        setPermissionMode: async () => undefined,
        applyFlagSettings: async () => {},
        stopTask: async () => {},
        close() {},
        rewindFiles: async () => ({ canRewind: false }),
        mcpServerStatus: async () => Object.keys(options.mcpServers ?? {}).map((name) => ({ name, status: 'connected' as const })),
        supportedCommands: async () => [],
        toggleMcpServer: async () => {},
      });
    };
}

test('Claude Code: the servers go in mcpServers next to the browser, from the next turn; a change restarts and resumes', async () => {
  const launches: Options[] = [];
  const t = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push(
        { id: 'c', label: 'C', type: 'claude', color: 1, secretRef: 'keychain:ezai/mcp-c' },
        { id: 'd', label: 'D', type: 'claude', color: 2, secretRef: 'keychain:ezai/mcp-d' },
      );
    },
    { engines: { claudeCode: () => new ClaudeRuntime(recordingSdk(launches)) } },
  );
  await t.app.secrets.set('keychain:ezai/mcp-c', 'dummy');
  await t.app.secrets.set('keychain:ezai/mcp-d', 'dummy');
  const cc = await connect(t);
  try {
    const s = await cc.request('sessions.create', { kind: 'code', profileId: 'c', prompt: 'one' });
    await done(t, s.id);
    assert.deepEqual(Object.keys(launches[0]?.mcpServers ?? {}).sort(), ['browser', 'ezai'], "only ezAI's own yet");
    const server = await cc.request('mcp.create', stdio());
    await cc.request('mcp.create', { name: 'web', transport: 'http', url: 'https://example.com/mcp', headers: { 'X-Key': 'hv' } });
    await cc.request('mcp.create', stdio({ name: 'for-d', scope: ['d'] }));
    await reply(t, cc, s.id, 'two');
    assert.equal(launches.length, 2, 'a new process for the new servers');
    const opts = must(launches[1]);
    assert.equal(opts.resume, 'sdk-1', 'which resumes the conversation');
    assert.deepEqual(Object.keys(opts.mcpServers ?? {}).sort(), ['browser', 'ezai', 'fake', 'web']);
    assert.deepEqual(opts.mcpServers?.fake, {
      type: 'stdio',
      command: process.execPath,
      args: [FAKE_MCP],
      env: { FAKE_MCP_TOKEN: SECRET },
    });
    assert.deepEqual(opts.mcpServers?.web, { type: 'http', url: 'https://example.com/mcp', headers: { 'X-Key': 'hv' } });
    assert.deepEqual(opts.settingSources, ['user', 'project', 'local'], "the account's own servers still load");
    const listed = await cc.request('sessions.mcp', { id: s.id });
    assert.deepEqual(listed.servers.map((x) => x.name).sort(), ['browser', 'ezai', 'fake', 'web'], "the session's MCP list shows them");
    await reply(t, cc, s.id, 'three');
    assert.equal(launches.length, 2, 'the same servers keep the process');
    await cc.request('mcp.update', { id: server.id, enabled: false });
    await reply(t, cc, s.id, 'four');
    assert.equal(launches.length, 3);
    assert.deepEqual(Object.keys(must(launches[2]).mcpServers ?? {}).sort(), ['browser', 'ezai', 'web']);

    const chat = await cc.request('sessions.create', { kind: 'chat', profileId: 'c', prompt: 'hi' });
    await done(t, chat.id);
    assert.deepEqual(must(launches.at(-1)).mcpServers, {}, 'a chat has no MCP servers');
  } finally {
    cc.close();
    await t.stop();
  }
});

async function signedIn(client: TestClient, type: 'chatgpt' | 'google') {
  const p = await client.request('profiles.add', { type, label: type });
  await client.request('profiles.login', { id: p.id });
  await client.waitEvent('profiles.login', (e) => e.id === p.id && e.ok);
  return p;
}

test('Codex: config.toml names the servers and the variables, Codex gets the values; a change restarts; calls are approved by ezAI', async () => {
  const t = await startTestDaemon();
  const cc = await connect(t);
  try {
    const p = await signedIn(cc, 'chatgpt');
    const other = await signedIn(cc, 'chatgpt');
    const server = await cc.request('mcp.create', stdio({ args: [FAKE_MCP, "it's"] }));
    await cc.request('mcp.create', {
      name: 'web',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: HEADER_SECRET },
    });
    await cc.request('mcp.create', { name: 'old', transport: 'sse', url: 'https://example.com/sse' });
    await cc.request('mcp.create', stdio({ name: 'elsewhere', scope: [other.id], env: {} }));
    const s = await cc.request('sessions.create', { kind: 'code', profileId: p.id, prompt: '[mcpconfig]' });
    await done(t, s.id);
    const report = JSON.parse(lastText((await cc.request('sessions.get', { id: s.id })).messages));
    const toml: string = report.toml;
    assert.match(toml, /^\[mcp_servers\.fake\]\ncommand = "\/bin\/sh"\n/m);
    assert.match(toml, /env_vars = \["EZAI_MCP_SECRET_0"\]/);
    assert.match(
      toml,
      /\[mcp_servers\.web\]\nurl = "https:\/\/example\.com\/mcp"\nenv_http_headers = \{ "Authorization" = "EZAI_MCP_SECRET_1" \}/,
    );
    assert.match(toml, /default_tools_approval_mode = "prompt"/);
    assert.ok(!toml.includes('[mcp_servers.old]'), 'Codex has no SSE client');
    assert.ok(!toml.includes('elsewhere'), 'scoped to another account');
    assert.ok(!toml.includes(SECRET) && !toml.includes('hdr-secret'), 'no value in the file');
    assert.deepEqual(Object.keys(report.env), ['EZAI_MCP_SECRET_0', 'EZAI_MCP_SECRET_1', 'EZAI_MCP_SECRET_2', 'EZAI_MCP_SECRET_3']);
    assert.deepEqual(
      { EZAI_MCP_SECRET_0: report.env.EZAI_MCP_SECRET_0, EZAI_MCP_SECRET_1: report.env.EZAI_MCP_SECRET_1 },
      { EZAI_MCP_SECRET_0: sha(SECRET), EZAI_MCP_SECRET_1: sha(HEADER_SECRET) },
    );
    assert.match(
      toml,
      /\[mcp_servers\.ezai\]\ncommand = "\/bin\/sh"\nargs = .*session-tools-main\.ts"\]\nenv_vars = \["EZAI_MCP_SECRET_2", "EZAI_MCP_SECRET_3"\]/,
      'the session tools',
    );

    // the approval goes through ezAI under the tool's MCP name
    await cc.request('sessions.send', { id: s.id, prompt: '[mcptool]' });
    const ap = await cc.waitEvent('session.approval', (e) => e.sid === s.id);
    assert.equal(ap.tool, 'mcp__fake__echo');
    assert.deepEqual(ap.input, { text: 'hi' });
    await cc.request('sessions.approve', { id: s.id, aid: ap.aid, allow: true });
    await done(t, s.id);
    assert.equal(lastText((await cc.request('sessions.get', { id: s.id })).messages), 'MCP accepted');

    await cc.request('mcp.delete', { id: server.id });
    const after = JSON.parse(await reply(t, cc, s.id, '[mcpconfig]'));
    assert.ok(!after.toml.includes('[mcp_servers.fake]'), 'a new Codex with the new file');
    assert.deepEqual(Object.keys(after.env), ['EZAI_MCP_SECRET_0', 'EZAI_MCP_SECRET_1', 'EZAI_MCP_SECRET_2']);
    for (const x of await cc.request('mcp.list')) await cc.request('mcp.delete', { id: x.id });
    const none = JSON.parse(await reply(t, cc, s.id, '[mcpconfig]'));
    assert.deepEqual(
      [...String(none.toml ?? '').matchAll(/^\[mcp_servers\.(\w+)\]/gm)].map((m) => m[1]),
      ['ezai'],
      "only ezAI's own server is left",
    );
  } finally {
    cc.close();
    await t.stop();
  }
});

test('Codex block: a stdio server without variables keeps its command; the provider block of an API account stays', () => {
  const { block, env } = codexMcp([{ name: 'plain', transport: 'stdio', command: 'npx', args: ['-y', 'srv'], env: {} }]);
  assert.match(block, /\[mcp_servers\.plain\]\ncommand = "npx"\nargs = \["-y", "srv"\]/);
  assert.deepEqual(env, {});
  const wrapped = codexMcp([{ name: 'w', transport: 'stdio', command: 'srv', args: ['a b'], env: { API_KEY: 'v' } }]);
  assert.match(
    wrapped.block,
    /args = \["-c", "export API_KEY=\\"\$EZAI_MCP_SECRET_0\\"; unset EZAI_MCP_SECRET_0; exec \\"\$0\\" \\"\$@\\"", "srv", "a b"\]/,
  );
  assert.deepEqual(wrapped.env, { EZAI_MCP_SECRET_0: 'v' });

  const dir = tempDir('codex-home');
  const file = join(dir, 'config.toml');
  writeFileSync(file, 'model = "mine"\n');
  const servers: McpLaunch[] = [{ name: 'plain', transport: 'stdio', command: 'npx', args: [], env: {} }];
  writeCodexMcp(dir, servers);
  assert.match(
    readFileSync(file, 'utf8'),
    /^model = "mine"\n\n# ezAI MCP servers[^\n]*\n\n\[mcp_servers\.plain\]/,
    'what else is in the file stays',
  );
  writeCodexConfig(dir, { label: 'API', baseUrl: 'https://api.example.com/v1', wireApi: 'responses', withKey: true });
  const both = readFileSync(file, 'utf8');
  assert.match(both, /^# Written by ezAI[\s\S]*\[model_providers\.ezai\][\s\S]*\[mcp_servers\.plain\]/, 'the provider, then the servers');
  writeCodexMcp(dir, []);
  assert.ok(!readFileSync(file, 'utf8').includes('mcp_servers'));
  assert.match(readFileSync(file, 'utf8'), /\[model_providers\.ezai\]/);
});

test('Google (ACP): session/new gets the stdio servers with their env, HTTP ones when the agent can, SSE ones not', async () => {
  const t = await startTestDaemon();
  const cc = await connect(t);
  try {
    const p = await signedIn(cc, 'google');
    await cc.request('mcp.create', stdio());
    await cc.request('mcp.create', {
      name: 'web',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: HEADER_SECRET },
    });
    await cc.request('mcp.create', { name: 'old', transport: 'sse', url: 'https://example.com/sse' });
    const s = await cc.request('sessions.create', { kind: 'code', profileId: p.id, prompt: '[mcp]' });
    await done(t, s.id);
    const got = JSON.parse(lastText((await cc.request('sessions.get', { id: s.id })).messages));
    assert.deepEqual(got.slice(0, 2), [
      { name: 'fake', command: process.execPath, args: [FAKE_MCP], env: [{ name: 'FAKE_MCP_TOKEN', value: sha(SECRET) }] },
      { type: 'http', name: 'web', url: 'https://example.com/mcp', headers: [{ name: 'Authorization', value: sha(HEADER_SECRET) }] },
    ]);
    assert.deepEqual(
      got[2].env.map((e: { name: string }) => e.name),
      ['EZAI_TOOLS_URL', 'EZAI_TOOLS_TOKEN'],
      'the session tools, with their token',
    );
    assert.equal(got[2].name, 'ezai');
  } finally {
    cc.close();
    await t.stop();
  }
  assert.deepEqual(acpMcpServers([{ name: 'x', transport: 'http', url: 'u', headers: {} }], { mcpHttp: false, mcpSse: true }), []);
});

test('a session host asks the daemon for the servers of its turn', async () => {
  const t = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'h', label: 'H', type: 'claude', color: 1, secretRef: 'keychain:ezai/mcp-h' });
    },
    { sessionHosts: true },
  );
  await t.app.secrets.set('keychain:ezai/mcp-h', 'dummy');
  const cc = await connect(t);
  try {
    await cc.request('mcp.create', stdio());
    const s = await cc.request('sessions.create', { kind: 'code', profileId: 'h', prompt: '[mcp]' });
    await done(t, s.id);
    assert.match(
      lastText((await cc.request('sessions.get', { id: s.id })).messages),
      /^MCP: fake\(stdio\), ezai\(stdio\) key: [0-9a-f]{16}$/,
    );
  } finally {
    cc.close();
    await t.stop();
  }
});
