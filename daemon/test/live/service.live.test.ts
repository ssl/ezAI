// Runs against the real installation, only with EZAI_LIVE=1: the launchd service comes back after its process dies.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const LIVE = process.env.EZAI_LIVE === '1';
const PLIST = join(homedir(), 'Library/LaunchAgents/nl.ezai.daemon.plist');
const CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const installed = existsSync(PLIST);

function daemonPid(): number | null {
  const out = spawnSync('launchctl', ['print', `gui/${process.getuid?.()}/nl.ezai.daemon`], { encoding: 'utf8' }).stdout;
  const m = /\bpid = (\d+)/.exec(out ?? '');
  return m ? Number(m[1]) : null;
}

async function healthy(timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if ((await fetch('http://127.0.0.1:7777/healthz', { signal: AbortSignal.timeout(1500) })).ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

test('live: launchd service is installed, running and healthy', { skip: !LIVE || !installed }, async () => {
  assert.ok(daemonPid(), 'launchd reports a running pid');
  assert.ok(await healthy(5000), 'healthz responds on 7777');
});

test('live: service comes back after its process is killed', { skip: !LIVE || !installed, timeout: 60_000 }, async () => {
  const before = daemonPid();
  assert.ok(before);
  process.kill(before, 'SIGKILL');
  let after: number | null = null;
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    after = daemonPid();
    if (after && after !== before) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(after && after !== before, `restarted with a new pid (before ${before}, after ${after})`);
  assert.ok(await healthy(15_000), 'healthy again after restart');
});

test('live: ezai doctor is all green', { skip: !LIVE || !installed, timeout: 60_000 }, () => {
  const out = execFileSync(process.execPath, [CLI, 'doctor'], { encoding: 'utf8' });
  assert.doesNotMatch(out, /✗/, out);
  assert.match(out, /✓ node/);
  assert.match(out, /✓ claude binary/);
  assert.match(out, /✓ ollama/);
});
