// Sessions on API accounts: chat straight to the provider, code through Claude Code or Codex, and what each kind refuses.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { SessionDetail, SessionInfo } from '../../protocol/index.ts';
import { sameBackend } from '../src/modules/sessions/account-move.ts';
import { HANDOVER_INSTRUCTIONS } from '../src/sessions/transfer.ts';
import { type FakeProvider, startFakeProvider } from './fakes/fake-provider.ts';
import { connect, must, partText, record, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines({ chat: true });

const KEY_ANT = 'sk-ant-api03-ANTANTANTANTANT';
const KEY_ROUTER = 'sk-or-v1-ROUTERROUTERROUTER';
const KEY_OAI = 'sk-proj-OAIOAIOAIOAIOAI';
const KEY_LLAMA = 'sk-llama-test';
const sha = (v: string) => `sha:${createHash('sha256').update(v).digest('hex').slice(0, 12)}`;

/** One fake provider for every account: it accepts any of the keys, by not checking them. */
const MODELS = {
  data: [
    { id: 'qwen/coder', context_length: 131_072, supported_parameters: ['tools', 'temperature'] },
    { id: 'tiny', context_length: 8192, supported_parameters: ['tools'] },
    { id: 'notools', context_length: 131_072, supported_parameters: ['temperature'] },
    // a window the fake's 18 tokens of context fill past half
    { id: 'mini', context_length: 30, supported_parameters: ['temperature'] },
  ],
};

let fp: FakeProvider;
let td: TestDaemon;
let c: TestClient;
let cwd: string;

async function settled(sid: string): Promise<SessionDetail> {
  for (let i = 0; i < 500; i++) {
    const g = await c.request('sessions.get', { id: sid });
    if (g.session.status !== 'running') return g;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`session ${sid} kept running`);
}
const lastText = (g: SessionDetail) =>
  partText(
    g.messages
      .filter((m) => m.role === 'assistant')
      .at(-1)
      ?.parts.find((p) => p.type === 'text'),
  );
const create = (p: { kind: 'chat' | 'code' } & Record<string, unknown>) =>
  c.request('sessions.create', { ...(p.kind === 'code' ? { cwd } : {}), ...p }) as Promise<SessionInfo>;
const reasonOf = async (op: string, params: object) => {
  const r = await c.raw(op, params);
  assert.equal(r.error?.code, 'bad_request', `${op} ${JSON.stringify(params)}: ${JSON.stringify(r.error)}`);
  return record(r.error?.details ?? {}, 'details').reason;
};

describe('sessions on API accounts', () => {
  const leaked: Record<string, string | undefined> = {};
  before(async () => {
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) {
      leaked[k] = process.env[k];
      process.env[k] = 'leak';
    }
    fp = await startFakeProvider({ models: MODELS });
    td = await startTestDaemon((cfg) => {
      cfg.profiles.push(
        { id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/a' },
        { id: 'gpt', label: 'GPT', type: 'chatgpt', color: 2 },
      );
    });
    await td.app.secrets.set('keychain:ezai/a', 'dummy');
    cwd = join(td.home, 'proj');
    mkdirSync(cwd);
    c = await connect(td);
    await c.request('profiles.addApi', { preset: 'anthropic', label: 'Ant', baseUrl: fp.url, key: KEY_ANT, models: ['claude-x'] });
    await c.request('profiles.addApi', {
      preset: 'openrouter',
      label: 'Router',
      baseUrl: `${fp.url}/v1`,
      codeBaseUrl: fp.url,
      key: KEY_ROUTER,
      models: ['qwen/coder'],
    });
    await c.request('profiles.addApi', { preset: 'openai', label: 'Oai', baseUrl: `${fp.url}/v1`, key: KEY_OAI, models: ['gpt-x'] });
    await c.request('profiles.addApi', {
      preset: 'vllm',
      label: 'Llama',
      baseUrl: `${fp.url}/v1`,
      codeProtocol: 'openai',
      key: KEY_LLAMA,
      models: ['qwen-x'],
    });
    // the model facts the availability checks read
    await c.request('profiles.models', { id: 'router', refresh: true });
  });
  after(async () => {
    c.close();
    await td.stop();
    await fp.close();
    for (const [k, v] of Object.entries(leaked)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('a chat streams from the provider, records tokens without a price, stops, and sends the whole history', async () => {
    const s = await create({ kind: 'chat', profileId: 'router', model: 'qwen/coder', prompt: 'hello there' });
    assert.equal(s.cwd, null);
    const g = await settled(s.id);
    assert.equal(g.session.status, 'idle');
    assert.equal(lastText(g), 'Echo: hello there');
    assert.ok(c.eventsOf('session.delta', (e) => e.sid === s.id).length >= 3);
    const usage = must(c.eventsOf('session.usage', (e) => e.sid === s.id)[0], 'usage event');
    assert.deepEqual(
      [usage.profileId, usage.model, usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, usage.costUsd],
      ['router', 'qwen/coder', 11, 2, 5, undefined],
    );
    const rows = await c.request('usage.summary', { groupBy: 'profile' });
    assert.ok(rows.some((r) => r.key === 'router' && r.inputTokens === 11 && r.outputTokens === 5));
    assert.ok((await c.request('usage.summary', { groupBy: 'model' })).some((r) => r.key === 'qwen/coder'));

    await c.request('sessions.send', { id: s.id, prompt: 'and again' });
    await settled(s.id);
    const req = must(fp.requests.filter((r) => r.path === '/v1/chat/completions').at(-1));
    assert.equal(req.headers.authorization, `Bearer ${KEY_ROUTER}`);
    const sent = (record(req.body).messages as unknown[]).map((m) => record(m).role);
    assert.deepEqual(sent, ['system', 'user', 'assistant', 'user']);

    const earlier = new Set(c.eventsOf('session.delta', (e) => e.sid === s.id).map((e) => e.messageId));
    await c.request('sessions.send', { id: s.id, prompt: 'wait [hang]' });
    await c.waitEvent('session.delta', (e) => e.sid === s.id && !earlier.has(e.messageId));
    await c.request('sessions.interrupt', { id: s.id });
    const stopped = await settled(s.id);
    assert.equal(stopped.session.status, 'idle');
    assert.equal(stopped.messages.at(-1)?.role, 'assistant', 'the text shown before the stop is kept');
  });

  test('a reply cut off at the output limit gets a note in the language of the app', async () => {
    const s = await create({ kind: 'chat', profileId: 'ant', model: 'claude-x', prompt: 'everything [long]' });
    const g = await settled(s.id);
    assert.equal(g.session.status, 'idle');
    assert.deepEqual(
      g.messages.slice(-2).map((m) => [m.role, partText(m.parts[0])]),
      [
        ['assistant', 'Echo: everything [long]'],
        ['system', '⚠ The reply was cut off at the output limit. Ask it to continue for the rest.'],
      ],
    );
    await c.request('settings.update', { language: 'nl' });
    try {
      await c.request('sessions.send', { id: s.id, prompt: 'more [long]' });
      const nl = await settled(s.id);
      assert.match(partText(nl.messages.at(-1)?.parts[0]), /^⚠ Het antwoord is afgekapt bij de uitvoerlimiet/);
      // the note is not sent back to the model
      const last = must(fp.requests.filter((r) => r.path === '/v1/messages').at(-1));
      assert.ok(!JSON.stringify(last.body).includes('output limit'));
      await c.request('sessions.send', { id: s.id, prompt: 'short' });
      assert.equal((await settled(s.id)).messages.at(-1)?.role, 'assistant');
    } finally {
      await c.request('settings.update', { language: 'en' });
    }
  });

  test('Claude Code on an Anthropic-compatible account gets that account’s endpoint and key, and no price', async () => {
    const env = async (profileId: string, model: string) => {
      const s = await create({ kind: 'code', profileId, model, prompt: '[env] [cost]' });
      const g = await settled(s.id);
      const usage = must(c.eventsOf('session.usage', (e) => e.sid === s.id)[0], 'usage event');
      assert.equal(usage.costUsd, undefined);
      const report = JSON.parse(lastText(g));
      envModels.push(report.envModel);
      return record(report.values) as Record<string, string>;
    };
    const envModels: unknown[] = [];
    const ant = await env('ant', 'claude-x');
    assert.equal(ant.ANTHROPIC_BASE_URL, fp.url);
    assert.equal(ant.ANTHROPIC_API_KEY, sha(KEY_ANT));
    assert.equal(ant.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(ant.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
    const router = await env('router', 'qwen/coder');
    assert.equal(router.ANTHROPIC_BASE_URL, fp.url);
    assert.equal(router.ANTHROPIC_AUTH_TOKEN, sha(KEY_ROUTER));
    assert.equal(router.ANTHROPIC_API_KEY, '');
    assert.equal(router.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'qwen/coder');
    // the model is in the env, so a new model gets a new Claude Code process
    assert.deepEqual(envModels, [null, 'qwen/coder']);
    assert.notEqual(router.ANTHROPIC_AUTH_TOKEN, ant.ANTHROPIC_API_KEY);
    for (const values of [ant, router]) {
      assert.ok(!Object.values(values).includes(sha('leak')));
      assert.equal(values.OPENAI_API_KEY, undefined);
    }
    // a Claude subscription keeps its price
    const s = await create({ kind: 'code', profileId: 'a', prompt: '[cost]' });
    await settled(s.id);
    assert.equal(must(c.eventsOf('session.usage', (e) => e.sid === s.id)[0]).costUsd, 0.25);
  });

  test('effort is left to the provider on accounts other than Anthropic and OpenAI', async () => {
    const router = await create({ kind: 'code', profileId: 'router', model: 'qwen/coder', prompt: 'x', effort: 'high' });
    assert.equal(router.effort, 'default');
    const ant = await create({ kind: 'code', profileId: 'ant', model: 'claude-x', prompt: 'x', effort: 'high' });
    assert.equal(ant.effort, 'high');
    await settled(router.id);
    await settled(ant.id);
  });

  test('Codex on an OpenAI-compatible account reads the custom provider from its own CODEX_HOME', async () => {
    const s = await create({ kind: 'code', profileId: 'oai', model: 'gpt-x', prompt: '[provider]' });
    const g = await settled(s.id);
    assert.equal(g.session.status, 'idle', JSON.stringify(g.messages.at(-1)));
    assert.deepEqual(JSON.parse(lastText(g)), {
      model_provider: 'ezai',
      base_url: `${fp.url}/v1`,
      env_key: 'EZAI_API_KEY',
      wire_api: 'responses',
      key: sha(KEY_OAI),
      model: 'gpt-x',
    });
  });

  test('Codex reaches a server other than OpenAI through a relay that turns namespace tools into plain functions and back', async () => {
    const responses = () => fp.requests.filter((r) => r.path.endsWith('/responses'));
    const before = responses().length;
    const s = await create({ kind: 'code', profileId: 'llama', model: 'qwen-x', prompt: '[responses]' });
    const g = await settled(s.id);
    assert.equal(g.session.status, 'idle', JSON.stringify(g.messages.at(-1)));
    // Codex gets the call back under the tool's own name and namespace
    assert.deepEqual(JSON.parse(lastText(g)), {
      override: true,
      output: [
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'navigate',
          namespace: 'mcp__browser',
          arguments: '{"url":"https://example.com"}',
        },
      ],
    });
    // the server saw plain functions, the history under the same names, and Codex's key
    const sent = must(responses()[before], 'request at the server');
    const body = record(sent.body, 'request body');
    assert.deepEqual(
      (body.tools as Record<string, unknown>[]).map((t) => [t.type, t.name]),
      [['function', 'mcp__browser__navigate']],
    );
    const call = (body.input as Record<string, unknown>[]).find((i) => i.type === 'function_call');
    assert.equal(call?.name, 'mcp__browser__navigate');
    assert.equal(call?.namespace, undefined);
    assert.equal(sent.headers.authorization, `Bearer ${KEY_LLAMA}`);
    assert.equal(sent.path, '/v1/responses');

    // OpenAI's own API takes namespaces: no relay there
    const o = await create({ kind: 'code', profileId: 'oai', model: 'gpt-x', prompt: '[responses]' });
    assert.deepEqual(JSON.parse(lastText(await settled(o.id))), { override: false, output: [] });
    const direct = record(must(responses().at(-1)).body, 'request body');
    assert.deepEqual(
      (direct.tools as Record<string, unknown>[]).map((t) => [t.type, t.name]),
      [['namespace', 'mcp__browser']],
    );
  });

  test('a chat compacts on /compact: a note with the summary, no reply, and the next turn goes on from the summary', async () => {
    const s = await create({ kind: 'chat', profileId: 'router', model: 'qwen/coder', prompt: 'plan the trip' });
    await settled(s.id);
    await c.request('sessions.send', { id: s.id, prompt: '/compact' });
    const g = await settled(s.id);
    assert.equal(g.session.status, 'idle');
    assert.deepEqual(
      g.messages.map((m) => m.role),
      ['user', 'assistant', 'user', 'system'],
    );
    const part = must(g.messages.at(-1)?.parts[0]);
    assert.ok(part.type === 'compaction' && !part.auto && /^Echo: Summarize the conversation above/.test(part.summary ?? ''));
    assert.ok(c.eventsOf('session.message', (e) => e.sid === s.id && e.message.role === 'system').length === 1);
    assert.equal(c.eventsOf('session.compacting', (e) => e.sid === s.id).length, 1);

    await c.request('sessions.send', { id: s.id, prompt: 'and now?' });
    await settled(s.id);
    const req = must(fp.requests.filter((r) => r.path === '/v1/chat/completions').at(-1));
    const sent = (record(req.body).messages as unknown[]).map((m) => record(m));
    assert.deepEqual(
      sent.map((m) => m.role),
      ['system', 'user'],
    );
    assert.match(String(sent[1]?.content), /^This conversation was compacted[\s\S]*and now\?$/);
  });

  test('a chat past the threshold of the settings compacts on its own, and not when that is switched off', async () => {
    const before = await c.request('settings.get');
    try {
      await c.request('settings.update', { autoCompactPercent: 50 });
      const on = await create({ kind: 'chat', profileId: 'router', model: 'mini', prompt: 'hello' });
      const g = await settled(on.id);
      assert.deepEqual(
        g.messages.map((m) => m.role),
        ['user', 'assistant', 'system'],
      );
      const part = must(g.messages.at(-1)?.parts[0]);
      assert.ok(part.type === 'compaction' && part.auto && !!part.summary);

      // the session's own switch wins over the setting, both ways
      const own = await c.request('sessions.update', { id: on.id, autoCompact: false });
      assert.equal(own.autoCompact, false);
      await c.request('sessions.send', { id: on.id, prompt: 'hello again' });
      assert.equal((await settled(on.id)).messages.filter((m) => m.role === 'system').length, 1);

      await c.request('settings.update', { autoCompact: false });
      const later = await create({ kind: 'chat', profileId: 'router', model: 'mini', prompt: 'hello' });
      assert.equal(later.autoCompact, null);
      await settled(later.id);
      await c.request('sessions.update', { id: later.id, autoCompact: true });
      await c.request('sessions.send', { id: later.id, prompt: 'hello again' });
      assert.ok((await settled(later.id)).messages.some((m) => m.parts[0]?.type === 'compaction'));

      const off = await create({ kind: 'chat', profileId: 'router', model: 'mini', prompt: 'hello' });
      assert.deepEqual(
        (await settled(off.id)).messages.map((m) => m.role),
        ['user', 'assistant'],
      );
    } finally {
      await c.request('settings.update', { autoCompact: before.autoCompact, autoCompactPercent: before.autoCompactPercent });
    }
  });

  test('the context fill of a session counts against the window the server lists, not the part Codex reports', async () => {
    const s = await create({ kind: 'code', profileId: 'router', model: 'qwen/coder', prompt: 'hi' });
    const g = await settled(s.id);
    // the fake Codex reports 200000; the model list says 131072
    assert.equal(g.session.context?.window, 131_072);
  });

  test('Codex compacts its thread on /compact and takes the compaction settings when its thread starts', async () => {
    const before = await c.request('settings.get');
    try {
      const s = await create({ kind: 'code', profileId: 'oai', model: 'gpt-x', prompt: '[compactconfig]' });
      // on by default, with a window ezAI does not know: Codex's own limit
      assert.equal(lastText(await settled(s.id)), '{}');
      await c.request('sessions.send', { id: s.id, prompt: '/compact' });
      const g = await settled(s.id);
      assert.equal(g.session.status, 'idle', JSON.stringify(g.messages.at(-1)));
      const note = must(g.messages.at(-1));
      assert.equal(note.role, 'system');
      assert.deepEqual(note.parts, [{ type: 'compaction', auto: false }]);
      assert.equal(c.eventsOf('session.compacting', (e) => e.sid === s.id).length, 1);

      // another setting is a new process, which resumes the thread with it; the window is the one Codex reported meanwhile
      await c.request('settings.update', { autoCompact: false });
      await c.request('sessions.send', { id: s.id, prompt: '[compactconfig]' });
      assert.deepEqual(JSON.parse(lastText(await settled(s.id))), {
        model_context_window: 200_000,
        model_auto_compact_token_limit: Number.MAX_SAFE_INTEGER,
      });
    } finally {
      await c.request('settings.update', { autoCompact: before.autoCompact, autoCompactPercent: before.autoCompactPercent });
    }
  });

  test('a kind the account or model cannot run is refused with its reason', async () => {
    assert.equal(await reasonOf('sessions.create', { kind: 'chat', profileId: 'gpt', prompt: 'x' }), 'no_chat_client');
    assert.equal(await reasonOf('sessions.create', { kind: 'code', profileId: 'router', model: 'notools', cwd, prompt: 'x' }), 'no_tools');
    assert.equal(
      await reasonOf('sessions.create', { kind: 'code', profileId: 'router', model: 'tiny', cwd, prompt: 'x' }),
      'context_small',
    );
    // the same model chats fine
    const chat = await create({ kind: 'chat', profileId: 'router', model: 'notools', prompt: 'x' });
    await settled(chat.id);
    const code = await create({ kind: 'code', profileId: 'router', model: 'qwen/coder', prompt: 'x' });
    await settled(code.id);
    assert.equal(await reasonOf('sessions.update', { id: code.id, model: 'notools' }), 'no_tools');
    assert.equal((await c.request('sessions.get', { id: code.id })).session.model, 'qwen/coder');
    const image = { mediaType: 'image/png', data: 'aGVsbG8=' };
    const refused = await c.raw('sessions.create', {
      kind: 'chat',
      profileId: 'router',
      model: 'qwen/coder',
      prompt: 'x',
      images: [image],
    });
    assert.equal(refused.error?.code, 'bad_request');
    assert.equal((await c.raw('sessions.send', { id: chat.id, prompt: 'x', images: [image] })).error?.code, 'bad_request');
    // the Anthropic preset takes images
    const seen = await create({ kind: 'chat', profileId: 'ant', model: 'claude-x', prompt: 'what is it', images: [image] });
    assert.equal(lastText(await settled(seen.id)), 'images: 1');
  });

  test('a Claude code session moved to an API account starts over with the history as text', async () => {
    const s = await create({ kind: 'code', profileId: 'a', prompt: 'remember the word teapot' });
    await settled(s.id);
    const before = must(td.app.db.prepare('SELECT sdk_session_id FROM sessions WHERE id=?').get(s.id)).sdk_session_id;
    assert.ok(before);
    const t = await c.request('sessions.transfer', { id: s.id, toProfileId: 'ant', model: 'claude-x' });
    assert.deepEqual([t.profileId, t.model], ['ant', 'claude-x']);
    assert.equal(must(td.app.db.prepare('SELECT sdk_session_id FROM sessions WHERE id=?').get(s.id)).sdk_session_id, null);
    const antDir = td.app.service('profiles').configDirFor('ant');
    assert.ok(
      !readdirSync(join(antDir, 'projects')).some((slug) => existsSync(join(antDir, 'projects', slug, `${before}.jsonl`))),
      'no transcript is copied to another provider',
    );
    await c.request('sessions.send', { id: s.id, prompt: 'which word?' });
    const text = lastText(await settled(s.id));
    assert.match(text, /^Echo: This continues an earlier conversation/);
    assert.match(text, /teapot/);
  });

  test('an API chat moves to Ollama, and not to an account without chat', async () => {
    const s = await create({ kind: 'chat', profileId: 'router', model: 'qwen/coder', prompt: 'hi' });
    await settled(s.id);
    assert.equal(await reasonOf('sessions.transfer', { id: s.id, toProfileId: 'gpt' }), 'no_chat_client');
    const t = await c.request('sessions.transfer', { id: s.id, toProfileId: 'local', model: 'llama' });
    assert.deepEqual([t.kind, t.profileId, t.model], ['chat', 'local', 'llama']);
    await c.request('sessions.send', { id: s.id, prompt: 'still there?' });
    assert.equal(lastText(await settled(s.id)), 'Echo: still there?');
  });

  test('a handover to an API account has its chat client write the document', async () => {
    const s = await create({ kind: 'code', profileId: 'a', prompt: 'build the thing' });
    await settled(s.id);
    const from = fp.requests.length;
    const h = await c.request('sessions.handover', { id: s.id, toProfileId: 'router', model: 'qwen/coder' });
    assert.deepEqual([h.kind, h.profileId, h.model], ['code', 'router', 'qwen/coder']);
    const writer = must(
      fp.requests.slice(from).find((r) => r.path === '/v1/chat/completions'),
      'the writer request',
    );
    const last = record((record(writer.body).messages as unknown[]).at(-1));
    assert.ok(String(last.content).startsWith(HANDOVER_INSTRUCTIONS));
    const g = await settled(h.id);
    assert.ok(partText(g.messages[0]?.parts[0]).startsWith('Echo: Write a handover document'));
  });

  test('routines and agents need a model that can run code; a task on an API account runs', async () => {
    const routine = { name: 'r', cron: '0 9 * * *', profileId: 'router', model: 'notools', prompt: 'x' };
    assert.equal(await reasonOf('routines.create', routine), 'no_tools');
    const ok = await c.request('routines.create', { ...routine, model: 'qwen/coder' });
    assert.equal(await reasonOf('routines.update', { id: ok.id, model: 'tiny' }), 'context_small');
    assert.equal(await reasonOf('agents.create', { name: 'ag', profileId: 'router', model: 'notools' }), 'no_tools');
    const agent = await c.request('agents.create', { name: 'ag', profileId: 'router', model: 'qwen/coder' });
    assert.equal(await reasonOf('agents.update', { id: agent.id, model: 'tiny' }), 'context_small');
    const task = await c.request('tasks.start', { profileId: 'router', model: 'qwen/coder', cwd, prompt: 'do it' });
    let done = task;
    for (let i = 0; i < 200 && (done.status === 'running' || done.status === 'queued'); i++) {
      await new Promise((r) => setTimeout(r, 20));
      done = await c.request('tasks.get', { id: task.id });
    }
    assert.equal(done.status, 'done');
  });
});

describe('API code sessions in a session host', () => {
  let host: TestDaemon;
  let hc: TestClient;
  before(async () => {
    fp = await startFakeProvider({ models: MODELS });
    host = await startTestDaemon(undefined, { sessionHosts: true });
    hc = await connect(host);
    await hc.request('profiles.addApi', {
      preset: 'openrouter',
      label: 'Router',
      baseUrl: `${fp.url}/v1`,
      codeBaseUrl: fp.url,
      key: KEY_ROUTER,
      models: ['qwen/coder'],
    });
  });
  after(async () => {
    hc.close();
    await host.stop();
    await fp.close();
  });

  test('the account env reaches the host, with the session model', async () => {
    const dir = join(host.home, 'proj');
    mkdirSync(dir);
    const s = await hc.request('sessions.create', { kind: 'code', profileId: 'router', model: 'qwen/coder', cwd: dir, prompt: '[env]' });
    let g = await hc.request('sessions.get', { id: s.id });
    for (let i = 0; i < 500 && g.session.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      g = await hc.request('sessions.get', { id: s.id });
    }
    assert.ok(host.app.service('sessions').has(s.id));
    // the host's stand-in names the variables only
    const names = partText(g.messages.at(-1)?.parts[0])
      .replace(/^env: /, '')
      .split(',');
    for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CONFIG_DIR'])
      assert.ok(names.includes(k), k);
  });
});

test('sameBackend: a Claude Code transcript resumes on Claude or the same API endpoint, never between Claude and Ollama', () => {
  const claude = { id: 'c1', label: 'C', type: 'claude', color: 1 } as const;
  const claude2 = { ...claude, id: 'c2' };
  const ollama = { id: 'o1', label: 'O', type: 'ollama', color: 2 } as const;
  const api = { id: 'p1', label: 'P', type: 'api', color: 3, codeBaseUrl: 'https://x.example/v1' } as const;
  assert.equal(sameBackend(claude, claude2), true);
  assert.equal(sameBackend(ollama, { ...ollama, id: 'o2' }), true);
  assert.equal(sameBackend(claude, ollama), false);
  assert.equal(sameBackend(ollama, claude), false);
  assert.equal(sameBackend(claude, api), false);
  assert.equal(sameBackend(api, { ...api, id: 'p2' }), true);
  assert.equal(sameBackend(api, { ...api, id: 'p2', codeBaseUrl: 'https://y.example/v1' }), false);
});
