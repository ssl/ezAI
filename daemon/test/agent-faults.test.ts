// Agent clients that misbehave. The real runtimes run against stand-in executables here, not the fake engines.

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SessionMessage } from '../../protocol/index.ts';
import { ClaudeRuntime } from '../src/sessions/claude-runtime.ts';
import { connect, must, partText, startTestDaemon, type TestClient, type TestDaemon } from './helpers.ts';

const bin = mkdtempSync(join(tmpdir(), 'ezai-stubs-'));
function executable(name: string, script: string): string {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}
process.env.EZAI_CODEX_BIN = executable(
  'codex',
  `exec "${process.execPath}" "${fileURLToPath(new URL('./fixtures/stub-codex.ts', import.meta.url))}" "$@"`,
);
process.env.EZAI_AGY_BIN = executable(
  'agy',
  `exec "${process.execPath}" "${fileURLToPath(new URL('./fixtures/stub-agy.ts', import.meta.url))}" "$@"`,
);
// a Claude Code that starts and then never says anything
process.env.EZAI_CLAUDE_BIN = executable('claude', 'exec cat >/dev/null');

let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push(
        { id: 'gpt', label: 'GPT', type: 'chatgpt', color: 1, linked: true },
        { id: 'goo', label: 'Google', type: 'google', color: 3, linked: true },
        { id: 'cl', label: 'Claude', type: 'claude', color: 2, secretRef: 'keychain:ezai/agent-faults-cl' },
      );
    },
    // the stand-in never ends an interrupted turn: give up on it at once instead of after INTERRUPT_GRACE_MS
    { engines: { claudeCode: () => new ClaudeRuntime(undefined, { interruptGraceMs: 50 }) } },
  );
  await td.app.secrets.set('keychain:ezai/agent-faults-cl', 'dummy');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
  rmSync(bin, { recursive: true, force: true });
});

const ended = async (sid: string) => (await td.app.service('sessions').wait(sid)).status;
const textOf = (messages: SessionMessage[]) =>
  messages
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => m.parts)
    .filter((p) => p.type === 'text')
    .map(partText);

async function withShortDeadline(fn: () => Promise<void>): Promise<void> {
  process.env.EZAI_ONE_OFF_TIMEOUT_MS = '300';
  try {
    await fn();
  } finally {
    delete process.env.EZAI_ONE_OFF_TIMEOUT_MS;
  }
}

test('chatgpt: notifications with the wrong shapes are read as empty, the turn goes on', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'gpt', prompt: 'go [garbage]' });
  assert.equal(await ended(s.id), 'idle');
  const got = await c.request('sessions.get', { id: s.id });
  assert.deepEqual(textOf(got.messages), ['still here']);
  // the file change with a broken `changes` still shows up as a tool call, without any paths
  assert.ok(got.messages.some((m) => m.parts.some((p) => p.type === 'tool_result' && p.toolUseId === 'chg-1' && p.content === '')));
});

/** A folder inside the daemon's file roots; the stubs answer differently by its name. */
function folder(name: string): string {
  const dir = join(td.home, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}
async function failure(sid: string): Promise<string> {
  assert.equal(await ended(sid), 'error');
  return (await c.waitEvent('session.error', (e) => e.sid === sid)).message;
}

test('chatgpt: an answer without the thread or the turn it should name fails the turn instead of leaving it waiting', async () => {
  const lost = await c.request('sessions.create', { kind: 'code', profileId: 'gpt', cwd: folder('no-thread'), prompt: 'go' });
  assert.match(await failure(lost.id), /Codex: the answer names no thread/);
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'gpt', prompt: 'go [no-turn]' });
  assert.match(await failure(s.id), /the answer names no turn/);
  // the session is not stuck: the next message gets its answer
  await c.request('sessions.send', { id: s.id, prompt: 'again' });
  assert.equal(await ended(s.id), 'idle');
  assert.deepEqual(textOf((await c.request('sessions.get', { id: s.id })).messages), ['ok']);
});

test('google: updates, a permission request and answers with the wrong shapes are read as empty, the turn goes on', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'goo', permissionMode: 'bypass', prompt: 'go [garbage]' });
  assert.equal(await ended(s.id), 'idle');
  const got = await c.request('sessions.get', { id: s.id });
  // a permission request without usable options is answered with "cancelled"; the text that was a number is dropped
  assert.deepEqual(textOf(got.messages), ['still here (cancelled)']);
  const parts = got.messages.flatMap((m) => m.parts);
  // the tool call with a broken title, kind and content shows up under a neutral name, with its raw output
  assert.deepEqual(
    parts.filter((p) => p.type === 'tool_use' || p.type === 'tool_result'),
    [
      { type: 'tool_use', toolUseId: 'call-1', name: 'Tool', input: { description: '' } },
      { type: 'tool_result', toolUseId: 'call-1', content: '{"n":1}' },
    ],
  );
  // of the model choices only the well-formed ones are offered
  assert.deepEqual(
    (await c.request('profiles.models', { id: 'goo' })).map(({ kinds: _kinds, ...m }) => m),
    [
      { id: 'gem-1', label: 'gem-1', profileType: 'google' },
      { id: 'gem-2', label: 'Gem 2', profileType: 'google' },
    ],
  );
});

test('google: a session/new answer that names no session fails the turn with that reason', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'goo', cwd: folder('no-session'), prompt: 'go' });
  assert.match(await failure(s.id), /Antigravity: the answer to session\/new names no session/);
});

test('codex: a server that refuses the developer role says how to move code to Claude Code', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'gpt', prompt: 'go [role]' });
  assert.match(
    await failure(s.id),
    /refused Codex's instructions \(unexpected status 400.*Unexpected message role.*test the code engine again/s,
  );
});

test('handover: a writer that hits its limit answers limit_reached', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'gpt', prompt: 'the word [limit] is in this transcript' });
  assert.equal(await ended(s.id), 'limit_reached');
  const err = must((await c.raw('sessions.handover', { id: s.id, toProfileId: 'gpt' })).error, 'error reply');
  assert.equal(err.code, 'limit_reached');
  assert.match(err.message, /usage limit/);
});

test('handover: a writer that hangs is given up on', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'gpt', prompt: 'wait [hang]' });
  await c.request('sessions.interrupt', { id: s.id });
  assert.equal(await ended(s.id), 'idle');
  await withShortDeadline(async () => {
    const err = must((await c.raw('sessions.handover', { id: s.id, toProfileId: 'gpt' })).error, 'error reply');
    assert.equal(err.code, 'unavailable');
    assert.match(err.message, /in time/);
  });
});

test('limit refresh: a Claude Code that hangs is given up on', async () => {
  await withShortDeadline(async () => {
    const err = must((await c.raw('profiles.refreshLimits', { id: 'cl' })).error, 'error reply');
    assert.equal(err.code, 'unavailable');
    assert.match(err.message, /in time/);
  });
});
