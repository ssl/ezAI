// Local model servers are used only when their loopback listener belongs to this user (or root, or Linux's `ollama` user).
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { fetchApiModels } from '../src/lib/api-models.ts';
import type { ListenerIo } from '../src/lib/listener.ts';
import { isLoopbackHost, modelServerChecks, modelServerRefusal } from '../src/lib/model-server.ts';
import { Ollama } from '../src/lib/ollama.ts';
import { ApiChatRuntime } from '../src/sessions/api-chat-runtime.ts';
import type { TurnInput, TurnSink } from '../src/sessions/runtime.ts';

const ME = 1000;
const OLLAMA_UID = 996;
const PASSWD = `root:x:0:0:root:/root:/bin/bash\nollama:x:${OLLAMA_UID}:${OLLAMA_UID}::/usr/share/ollama:/bin/false\nme:x:${ME}:${ME}::/home/me:/bin/bash\n`;

/** Linux as seen through /proc: `port` on 127.0.0.1 held by `uid`. */
const linux = (port: number, uid: number, passwd = PASSWD): ListenerIo & { reads: string[] } => {
  const reads: string[] = [];
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  const tcp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:${hex} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 ${uid} 0 1 1 0 100 0 0 10 0\n`;
  return {
    platform: 'linux',
    uid: ME,
    reads,
    read: async (f) => {
      reads.push(f);
      if (f === '/etc/passwd') return passwd;
      return f.endsWith('6') ? '' : tcp;
    },
  };
};

let stub: Server;
let port = 0;
let hits = 0;
before(async () => {
  stub = createServer((_req, res) => {
    hits++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ models: [], data: [] }));
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  const at = stub.address();
  if (at === null || typeof at === 'string') throw new Error('the stub has no port');
  port = at.port;
});
after(() => {
  modelServerChecks.io = undefined;
  modelServerChecks.ok.clear();
  stub.closeAllConnections();
  stub.close();
});
beforeEach(() => {
  modelServerChecks.ok.clear();
  hits = 0;
});

test('loopback hosts are recognised in every spelling URL gives them', () => {
  for (const url of [
    'http://127.0.0.1:1',
    'http://127.0.0.2:1',
    'http://localhost:1',
    'http://LOCALHOST.:1',
    'http://[::1]:1',
    'http://[::ffff:127.0.0.1]:1',
    'http://0.0.0.0:1',
    'http://2130706433:1',
  ])
    assert.equal(isLoopbackHost(new URL(url).hostname), true, url);
  for (const url of ['http://10.0.0.1:1', 'https://api.example.com', 'http://127.0.0.1.example.com', 'http://[fe80::1]:1'])
    assert.equal(isLoopbackHost(new URL(url).hostname), false, url);
});

test('a loopback port held by another user is refused with its port; mine, root and the ollama system user are used', async () => {
  const url = 'http://127.0.0.1:11434';
  modelServerChecks.io = linux(11434, 1001);
  assert.match((await modelServerRefusal(url, 'Ollama')) ?? '', /Port 11434 on 127\.0\.0\.1 is held by another user's process/);
  for (const uid of [ME, 0, OLLAMA_UID]) {
    modelServerChecks.ok.clear();
    modelServerChecks.io = linux(11434, uid);
    assert.equal(await modelServerRefusal(url, 'Ollama'), null, String(uid));
  }
  // without an ollama account, that uid is just another user
  modelServerChecks.ok.clear();
  modelServerChecks.io = linux(11434, OLLAMA_UID, 'root:x:0:0::/root:/bin/sh\n');
  assert.match((await modelServerRefusal(url, 'Ollama')) ?? '', /another user/);
  // the ollama user is trusted on Linux only
  modelServerChecks.ok.clear();
  modelServerChecks.io = { platform: 'darwin', uid: ME, lsof: async () => `p1\nu${OLLAMA_UID}\nn127.0.0.1:11434\n` };
  assert.match((await modelServerRefusal(url, 'Ollama')) ?? '', /another user/);
  modelServerChecks.ok.clear();
  modelServerChecks.io = linux(11435, ME);
  assert.match((await modelServerRefusal(url, 'Ollama')) ?? '', /Ollama is not reachable at 127\.0\.0\.1:11434/);
  modelServerChecks.io = { platform: 'darwin', lsof: async () => Promise.reject(new Error('spawn lsof ENOENT')) };
  assert.match((await modelServerRefusal(url, 'Ollama')) ?? '', /Could not check/);
});

test('a host elsewhere is not checked, and a good answer is kept briefly', async () => {
  const io = linux(11434, ME);
  modelServerChecks.io = io;
  assert.equal(await modelServerRefusal('https://api.example.com/v1', 'the model server'), null);
  assert.equal(io.reads.length, 0);
  assert.equal(await modelServerRefusal('http://127.0.0.1:11434', 'Ollama'), null);
  const after1 = io.reads.length;
  assert.equal(await modelServerRefusal('http://127.0.0.1:11434/api', 'Ollama'), null);
  assert.equal(io.reads.length, after1);
});

test('Ollama, the model list and API chat turns send nothing to a port another user holds', async () => {
  modelServerChecks.io = linux(port, 1001);
  const base = `http://127.0.0.1:${port}`;
  const refused = { code: 'unavailable', message: new RegExp(`Port ${port} on 127\\.0\\.0\\.1 is held by another user`) };
  await assert.rejects(new Ollama(base).list(), refused);
  await assert.rejects(async () => {
    for await (const _ of new Ollama(base).chat('m', [{ role: 'user', content: 'secret' }]));
  }, refused);
  const target = { protocol: 'openai' as const, baseUrl: `${base}/v1`, key: 'k', auth: 'bearer' as const, images: false, maxTokens: 10 };
  await assert.rejects(fetchApiModels(target), refused);
  const rt = new ApiChatRuntime(async () => target);
  const sink = { delta() {}, message() {}, usage() {}, limit() {}, cutOff() {} } as unknown as TurnSink;
  const input = { profileId: 'p', model: 'm', prompt: 'secret', history: [], memory: undefined } as unknown as TurnInput;
  await assert.rejects(rt.run(input, sink, new AbortController().signal), refused);
  assert.equal(hits, 0);
  // the same server held by me is used
  modelServerChecks.ok.clear();
  modelServerChecks.io = linux(port, ME);
  assert.deepEqual(await new Ollama(base).list(), []);
  assert.ok(hits > 0);
});
