import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ComputerError } from '../src/lib/computer/driver.ts';
import { type Exec, ensureHelper, runHelper } from '../src/lib/computer/helper.ts';
import { computerDriverFor, macDriver } from '../src/lib/computer/mac.ts';

const roots: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'ezai-computer-'));
  roots.push(d);
  return d;
};
after(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

function fakeSwiftc(opts: { fail?: boolean } = {}) {
  const calls: string[][] = [];
  const swiftc = async (args: string[]) => {
    calls.push(args);
    const out = args[args.indexOf('-o') + 1] as string;
    writeFileSync(out, '#!/bin/sh\n', { mode: 0o755 });
    await new Promise((r) => setTimeout(r, 20));
    if (opts.fail) throw new Error('error: no such module\nline 2\nline 3');
  };
  return { calls, swiftc };
}

const errKind = (kind: string, re?: RegExp) => (e: unknown) => e instanceof ComputerError && e.kind === kind && (!re || re.test(e.message));

test('the helper is built once and then reused', async () => {
  const home = tempDir();
  const { calls, swiftc } = fakeSwiftc();
  const path = await ensureHelper({ home, source: 'print(1)', swiftc });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.slice(0, 2), ['-O', '-o']);
  assert.match(path, /\/computer\/helper-[0-9a-f]{16}$/);
  assert.equal(statSync(join(home, 'computer')).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(join(home, 'computer')), [path.split('/').pop()]);
  assert.equal(await ensureHelper({ home, source: 'print(1)', swiftc }), path);
  assert.equal(calls.length, 1);
});

test('concurrent calls compile once', async () => {
  const home = tempDir();
  const { calls, swiftc } = fakeSwiftc();
  const paths = await Promise.all([1, 2, 3].map(() => ensureHelper({ home, source: 'print(2)', swiftc })));
  assert.equal(calls.length, 1);
  assert.equal(new Set(paths).size, 1);
});

test('a changed source builds a new helper and removes the old one', async () => {
  const home = tempDir();
  const { calls, swiftc } = fakeSwiftc();
  const a = await ensureHelper({ home, source: 'print(3)', swiftc });
  const b = await ensureHelper({ home, source: 'print(4)', swiftc });
  assert.notEqual(a, b);
  assert.equal(calls.length, 2);
  assert.deepEqual(readdirSync(join(home, 'computer')), [b.split('/').pop()]);
});

test('a failed build throws a helper error and leaves nothing behind', async () => {
  const home = tempDir();
  const { swiftc } = fakeSwiftc({ fail: true });
  await assert.rejects(
    ensureHelper({ home, source: 'print(5)', swiftc }),
    errKind('helper', /swiftc failed[\s\S]*xcode-select --install[\s\S]*no such module/),
  );
  assert.deepEqual(readdirSync(join(home, 'computer')), []);
});

const fakeExec = (stdout: string, code = 0): Exec => {
  return async () => ({ code, stdout, stderr: '' });
};

test('helper replies map to errors by kind', async () => {
  const path = '/fake/helper';
  assert.deepEqual(await runHelper({ op: 'cursor' }, { path, exec: fakeExec('{"x":1,"y":2}\n') }), { x: 1, y: 2 });
  await assert.rejects(
    runHelper({ op: 'move' }, { path, exec: fakeExec('{"error":"accessibility","message":"no"}\n', 1) }),
    errKind('accessibility', /Privacy & Security > Accessibility/),
  );
  await assert.rejects(runHelper({ op: 'x' }, { path, exec: fakeExec('{"error":"screen"}', 1) }), errKind('screen', /Screen Recording/));
  await assert.rejects(
    runHelper({ op: 'x' }, { path, exec: fakeExec('{"error":"input","message":"unknown op x"}', 1) }),
    errKind('helper', /unknown op x/),
  );
  await assert.rejects(runHelper({ op: 'x' }, { path, exec: fakeExec('garbage', 0) }), errKind('helper'));
  await assert.rejects(
    runHelper({ op: 'x' }, { path, exec: () => Promise.reject(new Error('spawn ENOENT')) }),
    errKind('helper', /did not run: spawn ENOENT/),
  );
});

function recorder(screen: boolean) {
  const calls: { file: string; args: string[]; input?: string }[] = [];
  const exec: Exec = async (file, args, opts) => {
    calls.push({ file, args, ...(opts?.input === undefined ? {} : { input: opts.input }) });
    if (file === '/fake/helper') {
      assert.deepEqual(args, [], 'the command goes on stdin, never in argv');
      const cmd = JSON.parse(opts?.input as string);
      if (cmd.op === 'info')
        return {
          code: 0,
          stdout: JSON.stringify({ screen, accessibility: false, display: { x: 0, y: 0, width: 1512, height: 982, scale: 2 } }),
          stderr: '',
        };
      return { code: 1, stdout: '{"error":"accessibility","message":"Accessibility permission is missing"}', stderr: '' };
    }
    if (file === 'screencapture') writeFileSync(args.at(-1) as string, 'png');
    if (file === 'sips') writeFileSync(args.at(-1) as string, 'jpeg bytes');
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, exec };
}

test('a screenshot is captured silently, scaled to the size and cleaned up', async () => {
  const tmp = tempDir();
  const { calls, exec } = recorder(true);
  const shot = await macDriver({ path: '/fake/helper', exec, tmpDir: tmp }).screenshot({ width: 1280, height: 832 });
  assert.deepEqual(shot, { data: Buffer.from('jpeg bytes').toString('base64'), mimeType: 'image/jpeg' });
  const [info, cap, sips] = calls;
  assert.deepEqual(JSON.parse(info?.input as string), { op: 'info' });
  assert.equal(cap?.file, 'screencapture');
  const raw = cap?.args.at(-1) as string;
  assert.deepEqual(cap?.args, ['-x', '-m', '-t', 'png', raw]);
  assert.ok(raw.startsWith(tmp));
  assert.equal(sips?.file, 'sips');
  assert.deepEqual(sips?.args.slice(0, 3), ['-z', '832', '1280']);
  assert.deepEqual(sips?.args.slice(-3, -1), [raw, '--out']);
  assert.deepEqual(readdirSync(tmp), []);
});

test('a screenshot without Screen Recording is refused before capturing', async () => {
  const tmp = tempDir();
  const { calls, exec } = recorder(false);
  await assert.rejects(
    macDriver({ path: '/fake/helper', exec, tmpDir: tmp }).screenshot({ width: 100, height: 100 }),
    errKind('screen', /Screen Recording/),
  );
  assert.deepEqual(
    calls.map((c) => c.file),
    ['/fake/helper'],
  );
  assert.deepEqual(readdirSync(tmp), []);
});

test('a failed capture still removes the temp files', async () => {
  const tmp = tempDir();
  const exec: Exec = async (file, args) => {
    if (file === '/fake/helper') return { code: 0, stdout: '{"screen":true,"accessibility":true,"display":{}}', stderr: '' };
    writeFileSync(args.at(-1) as string, 'half');
    return { code: 1, stdout: '', stderr: 'could not create image' };
  };
  await assert.rejects(
    macDriver({ path: '/fake/helper', exec, tmpDir: tmp }).screenshot({ width: 10, height: 10 }),
    errKind('helper', /could not create image/),
  );
  assert.deepEqual(readdirSync(tmp), []);
});

test('driver actions send helper commands and surface a missing Accessibility', async () => {
  const { calls, exec } = recorder(true);
  const d = macDriver({ path: '/fake/helper', exec });
  assert.deepEqual(await d.permissions(), { screen: true, accessibility: false });
  assert.deepEqual(await d.display(), { x: 0, y: 0, width: 1512, height: 982, scale: 2 });
  await assert.rejects(d.click({ x: 5, y: 6 }, 'right', 2, ['cmd']), errKind('accessibility', /System Settings/));
  assert.deepEqual(JSON.parse(calls.at(-1)?.input as string), { op: 'click', x: 5, y: 6, button: 'right', count: 2, modifiers: ['cmd'] });
  await assert.rejects(d.key([{ code: 36, modifiers: [] }]), errKind('accessibility'));
  assert.deepEqual(JSON.parse(calls.at(-1)?.input as string), { op: 'key', strokes: [{ code: 36, modifiers: [] }] });
});

test('openSettings opens the privacy pane for the permission', async () => {
  const { calls, exec } = recorder(true);
  const d = macDriver({ path: '/fake/helper', exec });
  await d.openSettings('screen');
  await d.openSettings('accessibility');
  assert.deepEqual(calls, [
    { file: 'open', args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'] },
    { file: 'open', args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'] },
  ]);
});

test('there is no computer driver outside macOS', () => {
  assert.equal(computerDriverFor('linux'), null);
  assert.equal(computerDriverFor('win32'), null);
  assert.ok(computerDriverFor('darwin'));
});

const hasSwiftc = (() => {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync('xcode-select', ['-p'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// builds the real helper and runs only the read-only info op: no event is posted and nothing is captured
test('the real helper builds and reports permissions and the display', { skip: !hasSwiftc, timeout: 240_000 }, async () => {
  const home = tempDir();
  const info = await runHelper<{ screen: unknown; accessibility: unknown; display: Record<string, unknown> }>({ op: 'info' }, { home });
  assert.equal(typeof info.screen, 'boolean');
  assert.equal(typeof info.accessibility, 'boolean');
  for (const k of ['x', 'y', 'width', 'height', 'scale']) assert.equal(typeof info.display[k], 'number', k);
  assert.ok((info.display.width as number) > 0);
});
