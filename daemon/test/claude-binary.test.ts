import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compareVersions, SDK_MIN_CLAUDE, sdkClaudeBinary } from '../src/sessions/claude-runtime.ts';

function fakeClaude(version: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ezai-claude-'));
  const file = join(dir, 'claude');
  writeFileSync(file, `#!/bin/sh\necho "${version} (Claude Code)"\n`);
  chmodSync(file, 0o755);
  return dir;
}

test('compareVersions orders dotted versions numerically', () => {
  assert.equal(compareVersions('2.1.310', '2.1.326'), -1);
  assert.equal(compareVersions('2.1.326', '2.1.326'), 0);
  assert.equal(compareVersions('2.10.0', '2.9.99'), 1);
});

test('the SDK gets the installed claude only when it is new enough', () => {
  const saved = process.env.EZAI_CLAUDE_BIN;
  delete process.env.EZAI_CLAUDE_BIN;
  try {
    const old = fakeClaude('2.1.310');
    assert.equal(sdkClaudeBinary(old), undefined);
    const cur = fakeClaude(SDK_MIN_CLAUDE);
    assert.equal(sdkClaudeBinary(cur), join(cur, 'claude'));
    assert.equal(sdkClaudeBinary(mkdtempSync(join(tmpdir(), 'ezai-empty-'))), undefined);
  } finally {
    if (saved !== undefined) process.env.EZAI_CLAUDE_BIN = saved;
  }
});
