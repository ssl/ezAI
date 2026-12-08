// Runs against the real local Ollama, only with EZAI_LIVE=1.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connect, must, partText, type TestClient } from '../helpers.ts';

const LIVE = process.env.EZAI_LIVE === '1';
const MODEL = process.env.EZAI_LIVE_OLLAMA_MODEL ?? 'gemma4:e4b';

async function ollamaUp(): Promise<boolean> {
  try {
    return (await fetch('http://127.0.0.1:11434/api/version', { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ezai-live-ollama-'));
  const work = join(home, 'work');
  mkdirSync(work);
  process.env.EZAI_HOME = home;
  const { defaultConfig, saveConfig } = await import('../../src/core/config.ts');
  const { startDaemon } = await import('../../src/daemon.ts');
  const { silentLogger } = await import('../../src/core/app.ts');
  const config = defaultConfig(0);
  config.fileRoots = [work];
  config.profiles = [{ id: 'local', label: 'Local', type: 'ollama', color: 4 }];
  saveConfig(config);
  const d = await startDaemon({ config, port: 0, logger: silentLogger });
  const c = await connect({ wsUrl: `ws://127.0.0.1:${d.http.port}/ws`, token: d.token });
  return {
    c,
    work,
    async stop() {
      c.close();
      await d.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function turnDone(c: TestClient, sid: string) {
  const r = await c.waitEvent('session.updated', (e) => e.session.id === sid && e.session.status === 'running', 30_000);
  return c.waitEvent(
    'session.updated',
    (e) =>
      e.session.id === sid && e.session.updatedAt > r.session.updatedAt && ['idle', 'error', 'limit_reached'].includes(e.session.status),
    240_000,
  );
}

async function assistantText(c: TestClient, id: string) {
  const g = await c.request('sessions.get', { id });
  return g.messages
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => m.parts)
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

test(`live: direct Ollama chat streams (${MODEL})`, { skip: !LIVE || !(await ollamaUp()), timeout: 300_000 }, async () => {
  const h = await start();
  try {
    const s = await h.c.request('sessions.create', {
      kind: 'chat',
      profileId: 'local',
      model: MODEL,
      prompt: 'Reply with exactly one word: ok',
    });
    await h.c.waitEvent('session.delta', (e) => e.sid === s.id, 240_000);
    const done = await turnDone(h.c, s.id);
    assert.equal(done.session.status, 'idle');
    assert.match((await assistantText(h.c, s.id)).toLowerCase(), /ok/);
  } finally {
    await h.stop();
  }
});

test(`live: the local profile runs Claude Code with tools through Ollama (${MODEL})`, {
  skip: !LIVE || !(await ollamaUp()),
  timeout: 400_000,
}, async () => {
  const h = await start();
  try {
    const s = await h.c.request('sessions.create', {
      kind: 'code',
      profileId: 'local',
      model: MODEL,
      cwd: h.work,
      permissionMode: 'plan',
      prompt: 'Reply with exactly one word: ok',
    });
    const done = await turnDone(h.c, s.id);
    assert.equal(done.session.status, 'idle', JSON.stringify(h.c.events.filter((e) => e.ev === 'session.error')));
    assert.ok((await assistantText(h.c, s.id)).trim().length > 0, 'got an answer');
  } finally {
    await h.stop();
  }
});

test(`live: handover written by the local model (${MODEL})`, { skip: !LIVE || !(await ollamaUp()), timeout: 400_000 }, async () => {
  const h = await start();
  try {
    const s = await h.c.request('sessions.create', {
      kind: 'chat',
      profileId: 'local',
      model: MODEL,
      prompt: 'We are planning a birthday party for Sam on Saturday. Reply with one short sentence.',
    });
    await turnDone(h.c, s.id);
    const n = await h.c.request('sessions.handover', { id: s.id, toProfileId: 'local', writerProfileId: 'local', model: MODEL });
    assert.equal(n.parentId, s.id);
    const g = await h.c.request('sessions.get', { id: n.id });
    const first = must(
      g.messages.find((m) => m.role === 'user'),
      'first user message',
    );
    const doc = first.parts.map(partText).join('');
    assert.ok(doc.length > 40, 'handover document written');
    assert.match(doc.toLowerCase(), /sam|party|feest|verjaardag|birthday/, 'document reflects the conversation');
  } finally {
    await h.stop();
  }
});
