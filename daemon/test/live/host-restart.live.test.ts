// A real Claude Code turn in a session host survives a daemon restart while an approval waits. Only with EZAI_LIVE=1.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connect, isToolResult, isToolUse, killSessionHosts, must, record, sessionHostPids } from '../helpers.ts';

const LIVE = process.env.EZAI_LIVE === '1';
/** How long the daemon stays away, with the approval waiting in the host. */
const AWAY_MS = 20_000;

interface LiveConfig {
  profiles?: Array<{ id: string; type: string; isolated?: boolean }>;
}
function firstClaudeProfile(): { id: string; isolated: boolean } | null {
  const file = process.env.EZAI_LIVE_CONFIG ?? join(homedir(), '.ezai', 'config.json');
  if (!existsSync(file)) return null;
  const cfg: LiveConfig = JSON.parse(readFileSync(file, 'utf8'));
  const p = (cfg.profiles ?? []).find((x) => x.type === 'claude');
  return p ? { id: String(p.id), isolated: p.isolated === true } : null;
}
const PROFILE = firstClaudeProfile();

test('live: a Claude Code turn with a waiting approval survives a daemon restart', {
  skip: !LIVE || !PROFILE,
  timeout: 240_000,
}, async () => {
  const profile = must(PROFILE, 'a Claude profile');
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
  config.profiles = [
    {
      id: profile.id,
      label: profile.id,
      type: 'claude',
      color: 1,
      secretRef: `keychain:ezai/${profile.id}`,
      ...(profile.isolated ? { isolated: true } : {}),
    },
  ];
  saveConfig(config);
  // the real host entry (daemon/src/host/main.ts), as `ezai daemon` starts it
  const start = () => startDaemon({ config, port: 0, logger: silentLogger, sessionHosts: {} });
  const where = (d: Awaited<ReturnType<typeof start>>) => ({ wsUrl: `ws://127.0.0.1:${d.http.port}/ws`, token: d.token });
  let daemon: Awaited<ReturnType<typeof start>> | undefined = await start();
  try {
    const c1 = await connect(where(daemon));
    c1.ws.on('error', () => {});
    const s = await c1.request('sessions.create', {
      kind: 'code',
      profileId: profile.id,
      model: 'haiku',
      cwd: work,
      permissionMode: 'ask',
      // writing a file is what Claude Code asks permission for in this mode; a harmless shell command would run unasked
      prompt: 'Use the Write tool to create the file restart.txt in the current folder with exactly this content: ezai-restart-ok',
    });
    await c1
      .waitEvent('session.approval', (e) => e.sid === s.id, 90_000)
      .catch((e: unknown) => {
        const seen = JSON.stringify(c1.events.filter((ev) => ev.ev !== 'session.delta')).slice(0, 3000);
        const log = join(home, 'logs', 'hosts', `${s.id}.log`);
        throw new Error(`${String(e)}; events: ${seen}; host log: ${existsSync(log) ? readFileSync(log, 'utf8').slice(-2000) : '(none)'}`);
      });
    const [pid] = sessionHostPids(home);
    assert.ok(pid, 'the session runs in a host');
    c1.close();
    await daemon.stop('detach');
    daemon = undefined;

    await new Promise((r) => setTimeout(r, AWAY_MS));
    assert.deepEqual(sessionHostPids(home), [pid]);
    process.kill(pid, 0); // throws when the host is gone

    daemon = await start();
    const c2 = await connect(where(daemon));
    const waiting = await c2.request('sessions.get', { id: s.id });
    assert.equal(waiting.session.status, 'waiting_approval');
    assert.equal(waiting.pendingApprovals.length, 1);
    await c2.request('sessions.approve', { id: s.id, aid: must(waiting.pendingApprovals[0]).aid, allow: true });
    const end = await c2.waitEvent(
      'session.updated',
      (e) => e.session.id === s.id && ['idle', 'error', 'limit_reached'].includes(e.session.status),
      120_000,
    );
    assert.equal(end.session.status, 'idle');
    const done = await c2.request('sessions.get', { id: s.id });
    const parts = done.messages.flatMap((m) => m.parts);
    const writes = parts.filter(isToolUse).filter((p) => p.name === 'Write');
    assert.equal(writes.length, 1, 'the file was asked for once');
    assert.match(String(record(must(writes[0]).input).content), /ezai-restart-ok/);
    assert.ok(
      parts.filter(isToolResult).some((p) => p.toolUseId === must(writes[0]).toolUseId && !p.isError),
      'the tool ran after the approval',
    );
    assert.match(readFileSync(join(work, 'restart.txt'), 'utf8'), /ezai-restart-ok/);
    assert.ok(!done.messages.some((m) => m.role === 'system'), 'no interruption was noted');
    assert.equal(new Set(done.messages.map((m) => m.id)).size, done.messages.length);
    assert.deepEqual(sessionHostPids(home), [pid], 'the same host all along');
    c2.close();
  } finally {
    await daemon?.stop().catch(() => {});
    killSessionHosts(home);
  }
});
