// Runs against the real Claude Code runtime and macOS Keychain, only with EZAI_LIVE=1 (npm run test:live).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RawData } from 'ws';
import { connect, isToolUse, must, type TestClient } from '../helpers.ts';

const LIVE = process.env.EZAI_LIVE === '1';
// every configured Claude profile is tried: the real config (~/.ezai/config.json or EZAI_LIVE_CONFIG) is read
interface LiveConfig {
  profiles?: Array<{ id: string; type: string; isolated?: boolean }>;
}
function configuredClaudeProfiles(): string[] {
  const file = process.env.EZAI_LIVE_CONFIG ?? join(homedir(), '.ezai', 'config.json');
  if (!existsSync(file)) return [];
  const cfg: LiveConfig = JSON.parse(readFileSync(file, 'utf8'));
  return (cfg.profiles ?? []).filter((p) => p.type === 'claude').map((p) => String(p.id));
}
const IDS = configuredClaudeProfiles();
function isolatedProfiles(): string[] {
  const file = process.env.EZAI_LIVE_CONFIG ?? join(homedir(), '.ezai', 'config.json');
  if (!existsSync(file)) return [];
  const cfg: LiveConfig = JSON.parse(readFileSync(file, 'utf8'));
  return (cfg.profiles ?? []).filter((p) => p.type === 'claude' && p.isolated).map((p) => String(p.id));
}
const ISOLATED = isolatedProfiles();
if (LIVE)
  test('live: at least one Claude profile is configured', () => {
    assert.ok(IDS.length > 0, 'no claude profiles in config');
  });

function hasKeychain(id: string): boolean {
  try {
    execFileSync('security', ['find-generic-password', '-s', 'ezai', '-a', id], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function startLive(profileIds: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'ezai-live-'));
  const work = join(home, 'work');
  mkdirSync(work);
  process.env.EZAI_HOME = home;
  delete process.env.EZAI_SECRETS; // real Keychain
  const { defaultConfig, saveConfig } = await import('../../src/core/config.ts');
  const { startDaemon } = await import('../../src/daemon.ts');
  const { silentLogger } = await import('../../src/core/app.ts');
  const config = defaultConfig(0);
  config.fileRoots = [work];
  config.claudeConfigDir = join(home, 'claude');
  config.profiles = profileIds.map((id, i) => ({
    id,
    label: id,
    type: 'claude' as const,
    color: i + 1,
    secretRef: `keychain:ezai/${id}`,
    ...(ISOLATED.includes(id) ? { isolated: true } : {}),
  }));
  saveConfig(config);
  const d = await startDaemon({ config, port: 0, logger: silentLogger });
  const td = { wsUrl: `ws://127.0.0.1:${d.http.port}/ws`, token: d.token };
  return {
    td,
    work,
    c: await connect(td),
    async stop(c: TestClient) {
      c.close();
      await d.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** A turn is finished once the session went through 'running' and left it again. */
async function turnDone(c: TestClient, sid: string) {
  // a real model may still ask for a tool (e.g. ExitPlanMode in plan mode): deny it so the turn can finish
  const onApproval = (raw: RawData) => {
    const f = JSON.parse(String(raw));
    if (f.ev === 'session.approval' && f.sid === sid && process.env.EZAI_LIVE_LOG)
      appendFileSync(process.env.EZAI_LIVE_LOG, `approval ${f.tool}\n`);
    if (f.ev === 'session.approval' && f.sid === sid) c.request('sessions.approve', { id: sid, aid: f.aid, allow: false }).catch(() => {});
  };
  c.ws.on('message', onApproval);
  try {
    return await turnDoneInner(c, sid);
  } finally {
    c.ws.off('message', onApproval);
  }
}

async function turnDoneInner(c: TestClient, sid: string) {
  const r = await c.waitEvent('session.updated', (e) => e.session.id === sid && e.session.status === 'running', 30_000);
  // only events after the run started count (the buffer may still hold the 'idle' from session creation)
  return c.waitEvent(
    'session.updated',
    (e) =>
      e.session.id === sid && e.session.updatedAt > r.session.updatedAt && ['idle', 'error', 'limit_reached'].includes(e.session.status),
    120_000,
  );
}

async function oneShot(c: TestClient, profileId: string, cwd: string) {
  const s = await c.request('sessions.create', {
    kind: 'code',
    profileId,
    model: 'haiku',
    cwd,
    permissionMode: 'plan',
    prompt: 'Reply with exactly: ok',
  });
  const done = await turnDone(c, s.id);
  assert.equal(done.session.status, 'idle', `session ended as ${done.session.status}`);
  const g = await c.request('sessions.get', { id: s.id });
  const text = g.messages
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => m.parts)
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('');
  assert.match(text.toLowerCase(), /ok/, `events: ${JSON.stringify(c.events.filter((e) => e.ev !== 'session.delta')).slice(0, 1500)}`);
  return s;
}

for (const id of IDS) {
  test(`live: ${id} replies in a plan-mode haiku session`, { skip: !LIVE, timeout: 150_000 }, async () => {
    assert.ok(hasKeychain(id), `configured profile ${id} has no Keychain token`);
    const h = await startLive([id]);
    try {
      await oneShot(h.c, id, h.work);
    } finally {
      await h.stop(h.c);
    }
  });
}

test(`live: transfer from ${IDS[0]} to ${IDS[1]}`, { skip: !LIVE || IDS.length < 2, timeout: 300_000 }, async () => {
  const from = must(IDS[0], 'first profile');
  const to = must(IDS[1], 'second profile');
  const h = await startLive([from, to]);
  try {
    const s = await oneShot(h.c, from, h.work);
    const t = await h.c.request('sessions.transfer', { id: s.id, toProfileId: to });
    assert.equal(t.id, s.id);
    assert.equal(t.profileId, to);
    await h.c.request('sessions.send', { id: t.id, prompt: 'Reply with exactly: ok' });
    const done = await turnDone(h.c, t.id);
    assert.equal(done.session.status, 'idle');
    assert.ok((await h.c.request('sessions.get', { id: t.id })).messages.length >= 4);
  } finally {
    await h.stop(h.c);
  }
});

const SHARED = IDS.filter((id) => !ISOLATED.includes(id));
test(`live: transfer from ${SHARED[0]} to isolated ${ISOLATED[0]} copies the transcript`, {
  skip: !LIVE || !SHARED.length || !ISOLATED.length,
  timeout: 300_000,
}, async () => {
  const from = must(SHARED[0], 'a shared profile');
  const to = must(ISOLATED[0], 'an isolated profile');
  const h = await startLive([from, to]);
  try {
    const s = await oneShot(h.c, from, h.work);
    const t = await h.c.request('sessions.transfer', { id: s.id, toProfileId: to });
    assert.equal(t.id, s.id);
    assert.equal(t.profileId, to);
    await h.c.request('sessions.send', { id: t.id, prompt: 'What exact word did you reply with before? Answer with just that word.' });
    const done = await turnDone(h.c, t.id);
    assert.equal(done.session.status, 'idle');
    const g = await h.c.request('sessions.get', { id: t.id });
    const last = must(g.messages.filter((m) => m.role === 'assistant').at(-1), 'assistant message')
      .parts.filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('');
    assert.match(last.toLowerCase(), /ok/, 'isolated profile continued the same conversation');
  } finally {
    await h.stop(h.c);
  }
});

test(`live: limits and models for ${IDS[0]}`, { skip: !LIVE || !IDS.length, timeout: 150_000 }, async () => {
  const id = must(IDS[0], 'a configured profile');
  const h = await startLive([id]);
  try {
    await oneShot(h.c, id, h.work);
    const limits = (await h.c.request('profiles.limits')).find((l) => l.profileId === id);
    assert.ok(limits && limits.windows.length >= 1, `no limit windows: ${JSON.stringify(limits)}`);
    const models = await h.c.request('profiles.models', { id: id });
    const groups = new Set(models.map((m) => m.group));
    assert.ok(groups.has('Claude Code') && groups.has('All models'), `groups: ${[...groups]}`);
  } finally {
    await h.stop(h.c);
  }
});

// a background Bash task outlives its turn, and subagent steps are tagged
const FIRST_ID = IDS[0];
test(`live: background task survives the turn and the process is reused (${FIRST_ID})`, {
  skip: !LIVE || !FIRST_ID,
  timeout: 240_000,
}, async () => {
  const id = must(FIRST_ID, 'a configured profile');
  const h = await startLive([id]);
  try {
    const s = await h.c.request('sessions.create', {
      kind: 'code',
      profileId: id,
      model: 'haiku',
      cwd: h.work,
      permissionMode: 'bypass',
      prompt:
        'Use the Bash tool with run_in_background set to true to run exactly: sleep 8 && echo bgdone. Do not wait for it. Then reply with exactly: started',
    });
    const done = await turnDone(h.c, s.id);
    assert.equal(done.session.status, 'idle');
    const started = await h.c.waitEvent('session.task', (e) => e.sid === s.id && e.task.background === true, 10_000);
    assert.equal((await h.c.request('sessions.get', { id: s.id })).process, true, 'process stays alive after the turn');
    const fin = await h.c.waitEvent(
      'session.task',
      (e) => e.sid === s.id && e.task.id === started.task.id && e.task.status === 'completed',
      90_000,
    );
    assert.ok(fin.task.endedAt);
    // a possible automatic follow-up turn (Claude reacting to the finished task) must end too
    await new Promise((r) => setTimeout(r, 3000));
    const st = (await h.c.request('sessions.get', { id: s.id })).session.status;
    if (st === 'running') await h.c.waitEvent('session.updated', (e) => e.session.id === s.id && e.session.status === 'idle', 60_000);
    assert.ok(!h.c.events.some((e) => e.ev === 'session.process' && e.sid === s.id && e.alive === false), 'process was not restarted');
    await h.c.request('sessions.send', { id: s.id, prompt: 'Reply with exactly: two' });
    const d2 = await turnDone(h.c, s.id);
    assert.equal(d2.session.status, 'idle');
    assert.ok(!h.c.events.some((e) => e.ev === 'session.process' && e.sid === s.id && e.alive === false), 'second turn reused the process');
  } finally {
    await h.stop(h.c);
  }
});

test(`live: subagent steps carry parentToolUseId (${FIRST_ID})`, { skip: !LIVE || !FIRST_ID, timeout: 240_000 }, async () => {
  const id = must(FIRST_ID, 'a configured profile');
  const h = await startLive([id]);
  try {
    const s = await h.c.request('sessions.create', {
      kind: 'code',
      profileId: id,
      model: 'haiku',
      cwd: h.work,
      permissionMode: 'bypass',
      prompt:
        'Use the Agent/Task tool (subagent_type general-purpose) and ask the subagent to run the Bash command `echo sub-ok` and report the output. Then reply with one short sentence.',
    });
    const done = await turnDone(h.c, s.id);
    assert.equal(done.session.status, 'idle');
    let parts = (await h.c.request('sessions.get', { id: s.id })).messages.flatMap((m) => m.parts);
    const parent = parts.filter(isToolUse).find((p) => p.name === 'Task' || p.name === 'Agent');
    assert.ok(parent, `no Task tool_use: ${JSON.stringify(parts.map((p) => (isToolUse(p) ? p.name : p.type)))}`);
    // a backgrounded agent reports after the turn: its parts arrive via session.tool and are stored too
    if (!parts.some((p) => p.parentToolUseId === parent.toolUseId)) {
      await h.c.waitEvent('session.tool', (e) => e.sid === s.id && e.part.parentToolUseId === parent.toolUseId, 90_000);
      parts = (await h.c.request('sessions.get', { id: s.id })).messages.flatMap((m) => m.parts);
    }
    assert.ok(
      parts.some((p) => p.parentToolUseId === parent.toolUseId),
      `subagent parts are tagged: ${JSON.stringify(parts.map((p) => [p.type, isToolUse(p) ? p.name : undefined, p.parentToolUseId]))}`,
    );
  } finally {
    await h.stop(h.c);
  }
});

test(`live: Claude uses the side browser (${FIRST_ID})`, { skip: !LIVE || !FIRST_ID, timeout: 240_000 }, async () => {
  const id = must(FIRST_ID, 'a configured profile');
  const h = await startLive([id]);
  try {
    const port = new URL(h.td.wsUrl.replace('ws://', 'http://')).port;
    const s = await h.c.request('sessions.create', {
      kind: 'code',
      profileId: id,
      model: 'haiku',
      cwd: h.work,
      permissionMode: 'ask',
      browser: true,
      prompt: `Use the browser navigate tool (mcp__browser__navigate) to open http://127.0.0.1:${port}/healthz and reply with only the value of the "version" field.`,
    });
    const done = await turnDone(h.c, s.id);
    assert.equal(done.session.status, 'idle');
    const parts = (await h.c.request('sessions.get', { id: s.id })).messages.flatMap((m) => m.parts);
    assert.ok(
      parts.some((p) => p.type === 'tool_use' && p.name === 'mcp__browser__navigate'),
      `tools used: ${JSON.stringify(parts.filter((p) => p.type === 'tool_use').map((p) => p.name))}`,
    );
    const text = parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('');
    assert.match(text, /0\.1\.0/);
  } finally {
    await h.stop(h.c);
  }
});

// the visible Electron browser view of the session, not the headless fallback
test(`live: Claude drives the desktop app's browser view (${FIRST_ID})`, { skip: !LIVE || !FIRST_ID, timeout: 300_000 }, async () => {
  const id = must(FIRST_ID, 'a configured profile');
  const h = await startLive([id]);
  const { _electron } = await import('playwright-core');
  const { createRequire } = await import('node:module');
  const port = new URL(h.td.wsUrl.replace('ws://', 'http://')).port;
  // `require('electron')` in plain Node resolves to the path of the Electron binary
  const electronPath: string = createRequire(import.meta.url)('electron');
  const app = await _electron.launch({
    executablePath: electronPath,
    args: ['desktop/main.cjs'],
    env: { ...process.env, EZAI_URL: `http://127.0.0.1:${port}`, EZAI_TOKEN: h.td.token, EZAI_DESKTOP_CDP_PORT: '9473' },
  });
  try {
    const s = await h.c.request('sessions.create', {
      kind: 'code',
      profileId: id,
      model: 'haiku',
      cwd: h.work,
      permissionMode: 'ask',
      browser: true,
      prompt: 'Reply with exactly: ok',
    });
    await turnDone(h.c, s.id);
    const win = await app.firstWindow();
    await win.evaluate((id) => {
      location.hash = `#/s/${id}`;
    }, s.id);
    const pane = win.locator('[data-part="browser-pane"][data-mode="desktop"]');
    await pane.waitFor({ timeout: 20_000 });
    await new Promise((r) => setTimeout(r, 1500)); // bind round trip
    assert.equal(await pane.locator('[data-part="browser-error"]').textContent(), '');
    await h.c.request('sessions.send', {
      id: s.id,
      prompt: `Use mcp__browser__navigate to open http://127.0.0.1:${port}/healthz and reply with only the "version" value.`,
    });
    const done = await turnDone(h.c, s.id);
    assert.equal(done.session.status, 'idle');
    const urls: string[] = await app.evaluate(({ webContents }) => webContents.getAllWebContents().map((w) => w.getURL()));
    assert.ok(urls.includes(`http://127.0.0.1:${port}/healthz`), `the visible view navigated: ${JSON.stringify(urls)}`);
  } finally {
    await app.close();
    await h.stop(h.c);
  }
});
