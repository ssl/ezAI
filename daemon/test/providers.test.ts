// ChatGPT (Codex app-server) and Google (ACP) accounts against stand-in executables.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { SessionMessage } from '../../protocol/index.ts';
import { connect, must, partText, record, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines, within } from './helpers.ts';

useFakeEngines();
process.env.EZAI_FAKE_LOGIN_MS = '50';

/** Waits until the turn is over and checks how it ended; a turn that never ends fails the test, so its daemon is still stopped. */
async function done(td: TestDaemon, sid: string, status = 'idle') {
  assert.equal((await within(td.app.service('sessions').wait(sid), 15_000, `turn of ${sid}`)).status, status);
}
const textOf = (messages: SessionMessage[]) =>
  messages
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => m.parts)
    .filter((p) => p.type === 'text')
    .map(partText);

async function signedIn(c: TestClient, type: 'chatgpt' | 'google', label: string) {
  const p = await c.request('profiles.add', { type, label });
  assert.equal(p.hasSecret, false);
  const login = await c.request('profiles.login', { id: p.id });
  if (type === 'chatgpt') assert.match(must(login.url, 'sign-in link'), /^https:\/\/auth\.openai\.com\//);
  await c.waitEvent('profiles.login', (e) => e.id === p.id && e.ok);
  assert.equal((await c.request('profiles.get', { id: p.id })).hasSecret, true);
  return p;
}

for (const type of ['chatgpt', 'google'] as const) {
  const reply = type === 'chatgpt' ? 'Codex' : 'Google';
  test(`${type}: sign in, chat, approve a tool, deny a tool, limit, interrupt`, async () => {
    const td = await startTestDaemon();
    const c = await connect(td);
    try {
      const p = await signedIn(c, type, `My ${reply}`);
      assert.equal((await c.request('profiles.test', { id: p.id })).ok, true);
      const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'hello' });
      assert.equal(s.model, 'default');
      await done(td, s.id);
      let got = await c.request('sessions.get', { id: s.id });
      assert.deepEqual(textOf(got.messages), [`${reply}: hello`]);

      await c.request('sessions.send', { id: s.id, prompt: 'run [tool]' });
      const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
      assert.equal(ask.tool, 'Bash');
      assert.equal(record(ask.input, 'tool input').command, 'echo hi');
      await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: true });
      await done(td, s.id);
      got = await c.request('sessions.get', { id: s.id });
      assert.ok(got.messages.some((m) => m.parts.some((x) => x.type === 'tool_result' && x.content === 'hi' && !x.isError)));
      assert.equal(textOf(got.messages).at(-1), 'Done.');

      await c.request('sessions.send', { id: s.id, prompt: 'again [tool]' });
      const ask2 = await c.waitEvent('session.approval', (e) => e.sid === s.id);
      await c.request('sessions.approve', { id: s.id, aid: ask2.aid, allow: false });
      await done(td, s.id);
      assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'Okay, skipped.');

      await c.request('sessions.send', { id: s.id, prompt: 'slow one [slow]' });
      await c.waitEvent('session.delta', (e) => e.sid === s.id);
      await c.request('sessions.interrupt', { id: s.id });
      await done(td, s.id);

      await c.request('sessions.send', { id: s.id, prompt: '[limit]' });
      await done(td, s.id, 'limit_reached');

      const models = await c.request('profiles.models', { id: p.id });
      assert.ok(models.length > 0);
      assert.ok(!models.some((m) => m.id === 'default')); // a concrete model, never a vague "Default"
    } finally {
      c.close();
      await td.stop();
    }
  });
}

test('chatgpt: allowing for the session is kept by ezAI, Codex gets a one-off answer', async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'chatgpt', 'My Codex');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: '[tool] [decision]' });
    const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
    await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: true, remember: 'session' });
    await done(td, s.id);
    assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'accept');
    // the same command again is answered from that rule, without a question
    c.events.length = 0;
    await c.request('sessions.send', { id: s.id, prompt: 'again [tool] [decision]' });
    await done(td, s.id);
    assert.deepEqual(c.eventsOf('session.approval'), []);
    assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'accept');
  } finally {
    c.close();
    await td.stop();
  }
});

test('chatgpt: Daybreak follows the account, a session can switch it, and a turn asks for it only on a model that offers it', async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'chatgpt', 'My Codex');
    assert.equal(p.daybreak, false);
    const models = await c.request('profiles.models', { id: p.id });
    assert.deepEqual(
      models.map((m) => [m.id, !!m.daybreak]),
      [
        ['gpt-test', true],
        ['gpt-test-mini', false],
      ],
    );
    const daybreak = async (sid: string, prompt = '[daybreak]') => {
      await c.request('sessions.send', { id: sid, prompt });
      await done(td, sid);
      return JSON.parse(must(textOf((await c.request('sessions.get', { id: sid })).messages).at(-1)));
    };

    // off: Codex starts as before, without the experimental API, and decides the program itself
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'hello' });
    assert.equal(s.daybreak, null);
    await done(td, s.id);
    assert.deepEqual(await daybreak(s.id), { experimental: false, program: null });

    // on for the account: a session that says nothing follows it, also on the model Codex picks
    assert.equal((await c.request('profiles.update', { id: p.id, daybreak: true })).daybreak, true);
    assert.deepEqual(await daybreak(s.id), { experimental: true, program: 'daybreakBlue' });
    await c.request('sessions.update', { id: s.id, model: 'gpt-test-mini' });
    assert.deepEqual(await daybreak(s.id), { experimental: true, program: null });
    await c.request('sessions.update', { id: s.id, model: 'gpt-test' });
    assert.deepEqual(await daybreak(s.id), { experimental: true, program: 'daybreakBlue' });

    // the session's own switch wins over the account, both ways
    assert.equal((await c.request('sessions.update', { id: s.id, daybreak: false })).daybreak, false);
    assert.deepEqual(await daybreak(s.id), { experimental: false, program: null });
    await c.request('profiles.update', { id: p.id, daybreak: false });
    await c.request('sessions.update', { id: s.id, daybreak: true });
    assert.deepEqual(await daybreak(s.id), { experimental: true, program: 'daybreakBlue' });

    // a new session can ask for it from its first turn, over the account's off
    const n = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: '[daybreak]', daybreak: true });
    assert.equal(n.daybreak, true);
    await done(td, n.id);
    assert.deepEqual(JSON.parse(must(textOf((await c.request('sessions.get', { id: n.id })).messages).at(-1))), {
      experimental: true,
      program: 'daybreakBlue',
    });

    // only ChatGPT has Daybreak
    const goo = await signedIn(c, 'google', 'Goo');
    await assert.rejects(c.request('profiles.update', { id: goo.id, daybreak: true }), /only for ChatGPT/);
    const g = await c.request('sessions.create', { kind: 'code', profileId: goo.id, prompt: 'hello' });
    await done(td, g.id);
    await assert.rejects(c.request('sessions.update', { id: g.id, daybreak: true }), /only for sessions on a ChatGPT account/);
    await assert.rejects(
      c.request('sessions.create', { kind: 'code', profileId: goo.id, prompt: 'hello', daybreak: true }),
      /only for sessions on a ChatGPT account/,
    );
  } finally {
    c.close();
    await td.stop();
  }
});

test('a conversation moves from Claude to ChatGPT and on to Google with its history', async () => {
  const td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'cl', label: 'Claude', type: 'claude', color: 1, secretRef: 'keychain:ezai/cl' });
  });
  const c = await connect(td);
  try {
    await td.app.secrets.set('keychain:ezai/cl', 'dummy');
    const gpt = await signedIn(c, 'chatgpt', 'GPT');
    const goo = await signedIn(c, 'google', 'Goo');
    const s = await c.request('sessions.create', { kind: 'code', profileId: 'cl', prompt: 'remember the word pelican' });
    await done(td, s.id);
    for (const [target, name] of [
      [gpt, 'Codex'],
      [goo, 'Google'],
    ] as const) {
      c.events.length = 0;
      await c.request('sessions.transfer', { id: s.id, toProfileId: target.id });
      await c.request('sessions.send', { id: s.id, prompt: `continue on ${name}` });
      await done(td, s.id);
      const last = must(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'assistant text');
      assert.match(last, new RegExp(`^${name}: This continues an earlier conversation`));
      assert.match(last, /pelican/);
      assert.match(last, new RegExp(`continue on ${name}$`));
    }
    // and back to Claude: the history comes along again
    c.events.length = 0;
    await c.request('sessions.transfer', { id: s.id, toProfileId: 'cl' });
    await c.request('sessions.send', { id: s.id, prompt: 'back home' });
    await done(td, s.id);
    assert.match(
      must(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'assistant text'),
      /pelican[\s\S]*back home$/,
    );
  } finally {
    c.close();
    await td.stop();
  }
});

test('limits, providers, missing client, one Google account, removal signs out', async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const gpt = await signedIn(c, 'chatgpt', 'GPT');
    await c.request('profiles.test', { id: gpt.id });
    const limits = await c.request('profiles.limits');
    const w = must(
      limits.find((l) => l.profileId === gpt.id),
      'limits of the ChatGPT account',
    ).windows;
    assert.deepEqual(
      w.map((x) => [x.key, x.utilization]),
      [
        ['five_hour', 0.25],
        ['seven_day', 0.1],
      ],
    );

    const chatgpt = async () =>
      must(
        (await c.request('profiles.providers')).find((p) => p.type === 'chatgpt'),
        'chatgpt provider',
      );
    assert.match(must((await chatgpt()).version, 'client version'), /fake/);

    await c.request('profiles.add', { type: 'google', label: 'Goo' });
    assert.equal((await c.raw('profiles.add', { type: 'google', label: 'Second' })).error?.code, 'conflict');

    const codex = process.env.EZAI_CODEX_BIN;
    process.env.EZAI_CODEX_BIN = '/nonexistent/codex';
    try {
      const err = must((await c.raw('profiles.login', { id: gpt.id })).error, 'error reply');
      assert.equal(err.code, 'unavailable');
      assert.match(err.message, /not installed/);
      assert.equal((await chatgpt()).installed, false);
    } finally {
      process.env.EZAI_CODEX_BIN = codex;
    }

    await c.request('profiles.remove', { id: gpt.id });
    assert.ok(!(await c.request('profiles.list')).some((p) => p.id === gpt.id));
  } finally {
    c.close();
    await td.stop();
  }
});

test('google: a permission request that names only the call id is judged by the announced call', async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'google', 'Goo');
    const plan = await c.request('sessions.create', { kind: 'code', profileId: p.id, permissionMode: 'plan', prompt: 'look [read]' });
    await done(td, plan.id);
    assert.equal(textOf((await c.request('sessions.get', { id: plan.id })).messages).at(-1), 'Read it.');

    const asking = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'look [read]' });
    const ask = await c.waitEvent('session.approval', (e) => e.sid === asking.id);
    assert.equal(ask.tool, 'Read');
    assert.deepEqual(ask.input, { path: 'notes.txt' });
    await c.request('sessions.approve', { id: asking.id, aid: ask.aid, allow: true });
    await done(td, asking.id);
  } finally {
    c.close();
    await td.stop();
  }
});

test('google: a read of a file the user sent along runs unasked; another file outside the folder still asks', async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'google', 'Goo');
    const up = await c.request('sessions.upload', { name: 'spec.md', size: 2, data: Buffer.from('hi').toString('base64') });
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: '[read:attached]', attachments: [up.id] });
    await done(td, s.id);
    assert.deepEqual(c.eventsOf('session.approval'), []);
    assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'Read it.');
    await c.request('sessions.send', { id: s.id, prompt: '[read:outside]' });
    const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
    assert.deepEqual(ask.input, { path: '/etc/hosts' });
    await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: false });
    await done(td, s.id);
  } finally {
    c.close();
    await td.stop();
  }
});

test('google: plan runs only reads inside the working folder unasked; a read outside it and a fetch ask', async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'google', 'Goo');
    const cwd = join(td.home, 'proj');
    mkdirSync(cwd);
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, cwd, permissionMode: 'plan', prompt: '[read]' });
    await done(td, s.id);
    assert.deepEqual(c.eventsOf('session.approval'), []);
    for (const [prompt, tool] of [
      ['[read:outside]', 'Read'],
      ['[fetch]', 'WebFetch'],
    ] as const) {
      await c.request('sessions.send', { id: s.id, prompt });
      const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
      assert.equal(ask.tool, tool, prompt);
      await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: false });
      await done(td, s.id);
      assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'Okay, skipped.', prompt);
      c.events.length = 0;
    }
    // edits are still refused without a question
    await c.request('sessions.send', { id: s.id, prompt: '[edit]' });
    await done(td, s.id);
    assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'Okay, skipped.');
    assert.deepEqual(c.eventsOf('session.approval'), []);
  } finally {
    c.close();
    await td.stop();
  }
});

test('google: the agent never gets a lasting allow, also not in bypass', async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'google', 'Goo');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'list [always]' });
    const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
    await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: true });
    await done(td, s.id);
    assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'Not allowed for good.');

    const bypass = await c.request('sessions.create', { kind: 'code', profileId: p.id, permissionMode: 'bypass', prompt: 'list [always]' });
    await done(td, bypass.id);
    assert.equal(textOf((await c.request('sessions.get', { id: bypass.id })).messages).at(-1), 'Not allowed for good.');
  } finally {
    c.close();
    await td.stop();
  }
});

test('chatgpt: a resumed thread gets the current settings, and every kind of limit counts as one', async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'chatgpt', 'GPT');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'hello' });
    await done(td, s.id);
    // another effort means another process, which has to resume the thread
    await c.request('sessions.update', { id: s.id, effort: 'high', permissionMode: 'accept-edits', model: 'gpt-test-mini' });
    await c.request('sessions.send', { id: s.id, prompt: '[resumed]' });
    await done(td, s.id);
    const sent = JSON.parse(must(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'assistant text'));
    assert.deepEqual(
      [sent.approvalPolicy, sent.sandbox, sent.model, sent.excludeTurns],
      ['untrusted', 'workspace-write', 'gpt-test-mini', true],
    );
    assert.ok(sent.threadId);

    for (const code of [
      'rateLimitExceeded',
      'sessionBudgetExceeded',
      'apiKeySpendLimitExceeded',
      'projectSpendLimitExceeded',
      'organizationSpendLimitExceeded',
    ]) {
      await c.request('sessions.send', { id: s.id, prompt: `[limit:${code}]` });
      await done(td, s.id, 'limit_reached');
    }
  } finally {
    c.close();
    await td.stop();
  }
});

test('chatgpt: every permission mode sends its Codex policy, also when it changes on a warm process', { timeout: 30_000 }, async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'chatgpt', 'GPT');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'hello' });
    await done(td, s.id);
    const expected = [
      ['ask', 'untrusted', 'readOnly'],
      ['plan', 'never', 'readOnly'],
      ['accept-edits', 'untrusted', 'workspaceWrite'],
      ['bypass', 'never', 'dangerFullAccess'],
      ['ask', 'untrusted', 'readOnly'],
    ] as const;
    for (const [mode, approvalPolicy, sandboxPolicy] of expected) {
      await c.request('sessions.update', { id: s.id, permissionMode: mode });
      await c.request('sessions.send', { id: s.id, prompt: '[policy]' });
      await done(td, s.id);
      const sent = JSON.parse(must(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'assistant text'));
      assert.deepEqual(sent, { approvalPolicy, sandboxPolicy }, mode);
    }
    // the same process all along: a fresh one would have resumed the thread
    await c.request('sessions.send', { id: s.id, prompt: '[resumed]' });
    await done(td, s.id);
    assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'null');
  } finally {
    c.close();
    await td.stop();
  }
});

test('chatgpt: accept-edits lets edits inside the working folder through and still asks for commands', { timeout: 30_000 }, async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'chatgpt', 'GPT');
    const cwd = join(td.home, 'proj');
    mkdirSync(cwd);
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, cwd, permissionMode: 'accept-edits', prompt: '[edit]' });
    await done(td, s.id);
    const last = async () => textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1);
    assert.equal(await last(), 'Edited.');
    assert.deepEqual(c.eventsOf('session.approval'), []);
    for (const [prompt, tool] of [
      ['[edit:outside]', 'Edit'],
      ['[edit:git]', 'Edit'],
      ['[tool]', 'Bash'],
    ] as const) {
      await c.request('sessions.send', { id: s.id, prompt });
      const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
      assert.equal(ask.tool, tool);
      await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: false });
      await done(td, s.id);
    }
    // in ask mode an edit inside the folder asks as well
    await c.request('sessions.update', { id: s.id, permissionMode: 'ask' });
    await c.request('sessions.send', { id: s.id, prompt: '[edit]' });
    const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id && e.tool === 'Edit');
    await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: true });
    await done(td, s.id);
    assert.equal(await last(), 'Edited.');
  } finally {
    c.close();
    await td.stop();
  }
});

test('chatgpt: a mode change during a turn is reported as waiting for the next message', { timeout: 30_000 }, async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'chatgpt', 'GPT');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, permissionMode: 'bypass', prompt: '[slow] go' });
    await c.waitEvent('session.delta', (e) => e.sid === s.id);
    const info = await c.request('sessions.update', { id: s.id, permissionMode: 'ask' });
    assert.deepEqual([info.permissionMode, info.turnPermissionMode], ['ask', 'bypass']);
    assert.equal((await c.request('sessions.get', { id: s.id })).session.turnPermissionMode, 'bypass');
    await done(td, s.id);
    const ended = await c.waitEvent(
      'session.updated',
      (e) => e.session.id === s.id && e.session.status === 'idle' && e.session.permissionMode === 'ask',
    );
    assert.equal(ended.session.turnPermissionMode, undefined);
    assert.equal((await c.request('sessions.get', { id: s.id })).session.turnPermissionMode, undefined);
    await c.request('sessions.send', { id: s.id, prompt: '[policy]' });
    await done(td, s.id);
    const sent = JSON.parse(must(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'assistant text'));
    assert.equal(sent.approvalPolicy, 'untrusted');
  } finally {
    c.close();
    await td.stop();
  }
});

test('chatgpt: a turn that ends in a limit no longer reports the mode it kept', { timeout: 30_000 }, async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'chatgpt', 'GPT');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, permissionMode: 'bypass', prompt: '[slow] [limit]' });
    const info = await c.request('sessions.update', { id: s.id, permissionMode: 'ask' });
    assert.equal(info.turnPermissionMode, 'bypass');
    await done(td, s.id, 'limit_reached');
    await c.waitEvent(
      'session.updated',
      (e) => e.session.id === s.id && e.session.status === 'limit_reached' && e.session.turnPermissionMode === undefined,
      3000,
    );
  } finally {
    c.close();
    await td.stop();
  }
});

test('chatgpt: a stop while turn/start is on its way interrupts the turn and keeps the process', { timeout: 30_000 }, async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'chatgpt', 'GPT');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'hello' });
    await done(td, s.id);
    await c.request('sessions.send', { id: s.id, prompt: '[slowstart] [long] a long answer' });
    await c.waitEvent('session.delta', (e) => e.sid === s.id);
    const stopped = Date.now();
    await c.request('sessions.interrupt', { id: s.id });
    await done(td, s.id);
    assert.ok(Date.now() - stopped < 3000, 'ended by the interrupt, not by giving up on the process');
    await c.request('sessions.send', { id: s.id, prompt: '[resumed]' });
    await done(td, s.id);
    assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'null');
  } finally {
    c.close();
    await td.stop();
  }
});

test('google: a mode change during a turn holds for the next permission request', { timeout: 30_000 }, async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'google', 'Goo');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, permissionMode: 'bypass', prompt: '[pause] [tool]' });
    await c.waitEvent('session.delta', (e) => e.sid === s.id);
    const info = await c.request('sessions.update', { id: s.id, permissionMode: 'ask' });
    assert.equal(info.turnPermissionMode, undefined);
    const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
    assert.equal(ask.tool, 'Bash');
    await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: false });
    await done(td, s.id);
    assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'Okay, skipped.');
  } finally {
    c.close();
    await td.stop();
  }
});

test('google: a mode change while the agent process starts holds for the first turn', { timeout: 30_000 }, async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'google', 'Goo');
    writeFileSync(join(td.app.service('profiles').configDirFor(p.id), 'slow-start'), '800');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, permissionMode: 'bypass', prompt: '[tool]' });
    await c.request('sessions.update', { id: s.id, permissionMode: 'ask' });
    const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
    assert.equal(ask.tool, 'Bash');
    await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: false });
    await done(td, s.id);
  } finally {
    c.close();
    await td.stop();
  }
});

test('google: accept-edits lets edits inside the working folder through and asks for the rest', { timeout: 30_000 }, async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'google', 'Goo');
    const cwd = join(td.home, 'proj');
    mkdirSync(cwd);
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, cwd, permissionMode: 'accept-edits', prompt: '[edit]' });
    await done(td, s.id);
    assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'Edited.');
    assert.deepEqual(c.eventsOf('session.approval'), []);
    // a file outside the folder, a dot-path inside it, and an input whose files cannot be read, are asked about
    for (const prompt of ['[edit:outside]', '[edit:git]', '[edit:unreadable]']) {
      await c.request('sessions.send', { id: s.id, prompt });
      const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
      assert.equal(ask.tool, 'Edit', prompt);
      await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: false });
      await done(td, s.id);
      assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'Okay, skipped.', prompt);
      c.events.length = 0;
    }
  } finally {
    c.close();
    await td.stop();
  }
});

test('google: a call of a kind ezAI does not know is never remembered by its title', { timeout: 30_000 }, async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    const p = await signedIn(c, 'google', 'Goo');
    const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: '[other]' });
    for (let i = 0; i < 2; i++) {
      if (i) await c.request('sessions.send', { id: s.id, prompt: '[other] again' });
      const ask = await c.waitEvent('session.approval', (e) => e.sid === s.id);
      assert.equal(ask.tool, 'Tool');
      await c.request('sessions.approve', { id: s.id, aid: ask.aid, allow: true, remember: 'session' });
      await done(td, s.id);
      assert.equal(textOf((await c.request('sessions.get', { id: s.id })).messages).at(-1), 'Ran it.');
      c.events.length = 0;
    }
  } finally {
    c.close();
    await td.stop();
  }
});

test('adding and signing in needs the admin scope', async () => {
  const td = await startTestDaemon();
  const c = await connect(td);
  try {
    for (const op of ['profiles.add', 'profiles.login', 'profiles.loginCancel']) assert.equal(td.app.ops.get(op)?.scope, 'admin');
    assert.equal((await c.raw('profiles.add', { type: 'claude', label: 'x' })).error?.code, 'bad_request');
  } finally {
    c.close();
    await td.stop();
  }
});

test('images: accounts say whether their engine takes them, and one that does not refuses the message instead of dropping the image', async () => {
  const td = await startTestDaemon((cfg) => {
    cfg.profiles.push(
      { id: 'cl', label: 'Claude', type: 'claude', color: 1, secretRef: 'keychain:ezai/images' },
      { id: 'local', label: 'Local', type: 'ollama', color: 2 },
    );
  });
  await td.app.secrets.set('keychain:ezai/images', 'dummy');
  const c = await connect(td);
  const images = [{ mediaType: 'image/png', data: 'aGk=' }];
  try {
    const gpt = await signedIn(c, 'chatgpt', 'GPT');
    const goo = await signedIn(c, 'google', 'Goo');
    const takes = new Map((await c.request('profiles.list')).map((p) => [p.type, p.images]));
    assert.deepEqual([takes.get('claude'), takes.get('ollama'), takes.get('chatgpt'), takes.get('google')], [true, true, false, false]);
    assert.deepEqual(
      (await c.request('profiles.providers')).map((p) => [p.type, p.images]),
      [
        ['claude', true],
        ['chatgpt', false],
        ['google', false],
        ['ollama', true],
        ['api', true],
      ],
    );

    for (const [p, name] of [
      [gpt, 'ChatGPT'],
      [goo, 'Google'],
    ] as const) {
      assert.equal(p.images, false);
      const before = (await c.request('sessions.list')).length;
      const refused = must(
        (await c.raw('sessions.create', { kind: 'code', profileId: p.id, prompt: 'look', images })).error,
        'error reply',
      );
      assert.deepEqual([refused.code, refused.message], ['bad_request', `${name} sessions cannot take images`]);
      assert.equal((await c.request('sessions.list')).length, before);

      const s = await c.request('sessions.create', { kind: 'code', profileId: p.id, prompt: 'hello' });
      await done(td, s.id);
      const stored = (await c.request('sessions.get', { id: s.id })).messages.length;
      assert.equal((await c.raw('sessions.send', { id: s.id, prompt: 'and this', images })).error?.code, 'bad_request');
      const after = await c.request('sessions.get', { id: s.id });
      assert.deepEqual([after.messages.length, after.session.status], [stored, 'idle']);
      // without an image the session goes on
      await c.request('sessions.send', { id: s.id, prompt: 'again' });
      await done(td, s.id);
    }

    const s = await c.request('sessions.create', { kind: 'code', profileId: 'cl', prompt: 'look', images });
    await done(td, s.id);
    assert.deepEqual((await c.request('sessions.get', { id: s.id })).messages[0]?.parts[0], { type: 'image', ...images[0] });
    await c.request('sessions.send', { id: s.id, prompt: 'and this', images });
    await done(td, s.id);
  } finally {
    c.close();
    await td.stop();
  }
});

test('google: the models an agent offered are still there after a restart, until the sign-in changes', async () => {
  const models = [
    { id: 'gem-1', label: 'Gem 1', profileType: 'google' as const },
    { id: 'gem-2', label: 'Gem 2', profileType: 'google' as const },
  ];
  const first = await startTestDaemon((cfg) => cfg.profiles.push({ id: 'g', label: 'G', type: 'google', color: 1, linked: true }));
  first.app.service('profiles').recordModels('g', models);
  first.app.service('profiles').recordModels('gone', models);
  await first.stop('detach');
  const td = await startTestDaemon(undefined, { home: first.home });
  const c = await connect(td);
  try {
    const profiles = td.app.service('profiles');
    assert.deepEqual(profiles.offeredModels('g'), models);
    const kinds = { chat: { ok: false, reason: 'no_chat_client', images: false }, code: { ok: true, images: false } };
    assert.deepEqual(
      await c.request('profiles.models', { id: 'g' }),
      models.map((m) => ({ ...m, kinds })),
    );
    assert.deepEqual(profiles.offeredModels('gone'), []);
    // a row that is not a list of models reads as none instead of reaching the picker
    td.app.db
      .prepare('UPDATE profile_models SET models = ? WHERE profile_id = ?')
      .run('[{"id":1},"x",{"id":"gem-3","label":"Gem 3"}]', 'g');
    assert.deepEqual(profiles.offeredModels('g'), [{ id: 'gem-3', label: 'Gem 3', profileType: 'google' }]);
    td.app.bus.emit('profile.credentials', 'g');
    assert.deepEqual(profiles.offeredModels('g'), []);
    assert.deepEqual(await c.request('profiles.models', { id: 'g' }), [{ id: 'default', label: 'Default', profileType: 'google', kinds }]);
  } finally {
    c.close();
    await td.stop();
  }
});

test('profiles.loginCancel ends a sign-in for the client that started it, and does nothing for another client', async (t) => {
  const td = await startTestDaemon();
  const c = await connect(td);
  const other = await connect(td);
  const quick = process.env.EZAI_FAKE_LOGIN_MS;
  t.after(async () => {
    process.env.EZAI_FAKE_LOGIN_MS = quick;
    c.close();
    other.close();
    await td.stop();
  });
  const gpt = await c.request('profiles.add', { type: 'chatgpt', label: 'Cancelled' });
  const goo = await c.request('profiles.add', { type: 'google', label: 'Kept' });

  process.env.EZAI_FAKE_LOGIN_MS = '300';
  await c.request('profiles.login', { id: gpt.id });
  assert.deepEqual(await c.request('profiles.loginCancel', { id: gpt.id }), {});

  // started later and slower, so the first sign-in would have ended before this one does
  process.env.EZAI_FAKE_LOGIN_MS = '900';
  await c.request('profiles.login', { id: goo.id });
  assert.deepEqual(await other.request('profiles.loginCancel', { id: goo.id }), {});
  await c.waitEvent('profiles.login', (e) => e.id === goo.id && e.ok);
  assert.equal((await c.request('profiles.get', { id: goo.id })).hasSecret, true);

  assert.deepEqual(c.eventsOf('profiles.login'), []);
  assert.equal((await c.request('profiles.get', { id: gpt.id })).hasSecret, false);
  assert.deepEqual(await c.request('profiles.loginCancel', { id: 'nope' }), {});
  assert.equal((await c.raw('profiles.loginCancel', {})).error?.code, 'bad_request');
});
