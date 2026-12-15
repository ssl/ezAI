// Later turns, and turns after a daemon restart, continue the same Claude Code session.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connect, type TestClient } from './helpers.ts';

async function boot(home: string, work: string) {
  process.env.EZAI_HOME = home;
  process.env.EZAI_SECRETS = 'file';
  const { defaultConfig, saveConfig } = await import('../src/core/config.ts');
  const { startDaemon } = await import('../src/daemon.ts');
  const { silentLogger } = await import('../src/core/app.ts');
  const { fakeEngines } = await import('./fakes/index.ts');
  const config = defaultConfig(0);
  config.fileRoots = [work];
  config.claudeConfigDir = join(home, 'claude');
  config.profiles = [{ id: 'p1', label: 'P1', type: 'claude', color: 1, secretRef: 'keychain:ezai/p1' }];
  saveConfig(config);
  const d = await startDaemon({ config, port: 0, logger: silentLogger, engines: fakeEngines() });
  await d.app.secrets.set('keychain:ezai/p1', 'dummy');
  const c = await connect({ wsUrl: `ws://127.0.0.1:${d.http.port}/ws`, token: d.token });
  return { d, c };
}

async function turn(c: TestClient, sid: string) {
  const r = await c.waitEvent('session.updated', (e) => e.session.id === sid && e.session.status === 'running');
  return c.waitEvent(
    'session.updated',
    (e) => e.session.id === sid && e.session.updatedAt >= r.session.updatedAt && e.session.status === 'idle',
  );
}

/** The fake runtime appends one user entry per turn to <configDir>/projects/<slug>/<sdkId>.jsonl, so one file is one resumed session. */
function transcripts(home: string): Array<{ file: string; lines: number }> {
  const root = join(home, 'claude', 'projects');
  return readdirSync(root).flatMap((slug) =>
    readdirSync(join(root, slug)).map((f) => ({
      file: f,
      lines: readFileSync(join(root, slug, f), 'utf8')
        .trim()
        .split('\n')
        .filter((l) => JSON.parse(l).type === 'user').length,
    })),
  );
}

test('second turn and a turn after daemon restart resume the same sdk session', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ezai-resume-'));
  const work = join(home, 'work');
  mkdirSync(work);
  let { d, c } = await boot(home, work);
  try {
    const s = await c.request('sessions.create', { kind: 'code', profileId: 'p1', model: 'sonnet', cwd: work, prompt: 'first' });
    await turn(c, s.id);
    await c.request('sessions.send', { id: s.id, prompt: 'second' });
    await turn(c, s.id);
    let t = transcripts(home);
    assert.equal(t.length, 1, 'one sdk session for both turns');
    assert.equal(t[0]?.lines, 2);

    c.close();
    await d.stop();
    ({ d, c } = await boot(home, work));
    const g = await c.request('sessions.get', { id: s.id });
    assert.equal(g.session.status, 'idle');
    assert.deepEqual(
      g.messages.map((m) => m.role),
      ['user', 'assistant', 'user', 'assistant'],
      'history survives restart',
    );

    await c.request('sessions.send', { id: s.id, prompt: 'third' });
    await turn(c, s.id);
    t = transcripts(home);
    assert.equal(t.length, 1, 'still the same sdk session after restart');
    assert.equal(t[0]?.lines, 3);
    assert.equal((await c.request('sessions.get', { id: s.id })).messages.length, 6);
  } finally {
    c.close();
    await d.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test('"allow for this session" still holds after a daemon restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ezai-resume-'));
  const work = join(home, 'work');
  mkdirSync(work);
  let { d, c } = await boot(home, work);
  try {
    const s = await c.request('sessions.create', { kind: 'code', profileId: 'p1', model: 'sonnet', cwd: work, prompt: '[tool] one' });
    const ap = await c.waitEvent('session.approval', (e) => e.sid === s.id);
    await c.request('sessions.approve', { id: s.id, aid: ap.aid, allow: true, remember: 'session' });
    await c.waitEvent('session.updated', (e) => e.session.id === s.id && e.session.status === 'idle');

    c.close();
    await d.stop();
    ({ d, c } = await boot(home, work));

    await c.request('sessions.send', { id: s.id, prompt: '[tool] two' });
    await turn(c, s.id);
    assert.equal(c.eventsOf('session.approval', (e) => e.sid === s.id).length, 0, 'not asked again');
    const parts = (await c.request('sessions.get', { id: s.id })).messages.flatMap((m) => m.parts);
    assert.equal(parts.filter((p) => p.type === 'tool_result' && !p.isError).length, 2, 'both tool calls ran');

    // a session that was never told so is still asked
    const other = await c.request('sessions.create', { kind: 'code', profileId: 'p1', model: 'sonnet', cwd: work, prompt: '[tool] three' });
    const asked = await c.waitEvent('session.approval', (e) => e.sid === other.id);
    await c.request('sessions.approve', { id: other.id, aid: asked.aid, allow: false });
    await c.waitEvent('session.updated', (e) => e.session.id === other.id && e.session.status === 'idle');
  } finally {
    c.close();
    await d.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
