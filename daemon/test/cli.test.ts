import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Config } from '../src/core/config.ts';
import { must } from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
let home: string;
let launchd: string;

function cli(
  args: string[],
  opts: { stdin?: string; env?: Record<string, string> } = {},
): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, EZAI_HOME: home, EZAI_SECRETS: 'file', EZAI_LAUNCHD_DIR: launchd, EZAI_LAUNCHD_DRYRUN: '1', ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.stderr.on('data', (d) => {
      err += d;
    });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code: code ?? -1, out, err }));
    p.stdin.end(opts.stdin ?? '');
  });
}

const readConfig = (): Config => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
const readSecrets = (): Record<string, string> => JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'));
const profile = (id: string) =>
  must(
    readConfig().profiles.find((x) => x.id === id),
    `profile ${id}`,
  );
const portOf = (s: Server): number => {
  const a = s.address();
  if (!a || typeof a === 'string') throw new Error('server is not listening on a port');
  return a.port;
};

before(() => {
  home = mkdtempSync(join(tmpdir(), 'ezai-cli-'));
  launchd = join(home, 'LaunchAgents');
});
after(() => {
  rmSync(home, { recursive: true, force: true });
});

test('profile list shows the default ollama profile', async () => {
  const r = await cli(['profile', 'list']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /local\s+ollama/);
});

test('profile add claude reads the token from stdin and stores it by reference', async () => {
  const r = await cli(['profile', 'add', 'personal', '--type', 'claude', '--label', 'Personal', '--color', '2'], {
    stdin: 'sk-ant-oat01-testtoken\n',
  });
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes('testtoken') && !r.err.includes('testtoken'));
  const p = profile('personal');
  assert.deepEqual(
    { type: p.type, label: p.label, color: p.color, secretRef: p.secretRef },
    { type: 'claude', label: 'Personal', color: 2, secretRef: 'keychain:ezai/personal' },
  );
  assert.ok(!readFileSync(join(home, 'config.json'), 'utf8').includes('testtoken'));
  assert.equal(readSecrets()['keychain:ezai/personal'], 'sk-ant-oat01-testtoken');
  const l = await cli(['profile', 'list']);
  assert.match(l.out, /personal\s+claude\s+Personal\s+2\s+yes/);
});

test('profile add rejects duplicates, bad ids, missing type, empty stdin and token in argv', async () => {
  assert.equal((await cli(['profile', 'add', 'personal', '--type', 'claude'], { stdin: 'x' })).code, 1);
  assert.equal((await cli(['profile', 'add', 'Bad_Id', '--type', 'claude'], { stdin: 'x' })).code, 2);
  assert.equal((await cli(['profile', 'add', 'nt'])).code, 2);
  assert.equal((await cli(['profile', 'add', 'empty', '--type', 'claude'], { stdin: '\n' })).code, 1);
  assert.equal((await cli(['profile', 'add', 'argv', '--type', 'claude', '--token', 'abc'])).code, 2);
  assert.ok(!(await cli(['profile', 'list'])).out.includes('empty'));
});

test('profile add creates an ollama profile and an isolated claude profile', async () => {
  assert.equal((await cli(['profile', 'add', 'gpu', '--type', 'ollama'])).code, 0);
  assert.equal((await cli(['profile', 'add', 'work', '--type', 'claude', '--isolated'], { stdin: 'tok-work' })).code, 0);
  assert.equal(profile('work').isolated, true);
  assert.equal(profile('gpu').secretRef, undefined);
});

test('profile test fails without a token, and remove deletes the profile and its secret', async () => {
  assert.equal((await cli(['profile', 'test', 'nope'])).code, 1);
  const r = await cli(['profile', 'remove', 'work']);
  assert.equal(r.code, 0, r.err);
  assert.equal(readSecrets()['keychain:ezai/work'], undefined);
  assert.ok(!(await cli(['profile', 'list'])).out.includes('work'));
  assert.equal((await cli(['profile', 'remove', 'work'])).code, 1);
  await cli(['profile', 'add', 'tmp', '--type', 'claude'], { stdin: 't' });
  const s = readSecrets();
  delete s['keychain:ezai/tmp'];
  writeFileSync(join(home, 'secrets.json'), JSON.stringify(s));
  const t = await cli(['profile', 'test', 'tmp']);
  assert.equal(t.code, 1);
  assert.match(t.out, /no token stored/);
});

test('service install writes a launchd plist, status reports it and uninstall removes it', async () => {
  const r = await cli(['service', 'install']);
  assert.equal(r.code, 0, r.err);
  const file = join(launchd, 'nl.ezai.daemon.plist');
  const plist = readFileSync(file, 'utf8');
  assert.match(plist, /<string>nl\.ezai\.daemon<\/string>/);
  // Homebrew's stable opt/ symlink instead of a versioned Cellar path
  const optNode = process.execPath.replace(/\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/, '/opt/$1/bin/node');
  assert.ok(plist.includes(`<string>${optNode}</string>`) || plist.includes(`<string>${process.execPath}</string>`), 'plist runs node');
  assert.match(plist, /daemon\/src\/cli\.ts<\/string>\s*<string>start<\/string>/);
  assert.match(plist, /\.local\/bin/);
  assert.match(plist, /\/opt\/homebrew\/bin/);
  assert.match(plist, new RegExp(`${reEsc(join(home, 'logs'))}/daemon\\.log`));
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.ok(existsSync(join(home, 'logs')));
  const s = await cli(['service', 'status']);
  assert.equal(s.code, 0);
  assert.match(s.out, /installed/);
  assert.equal((await cli(['service', 'uninstall'])).code, 0);
  assert.ok(!existsSync(file));
  assert.equal((await cli(['service', 'status'])).code, 1);
});

/** A folder with a `claude` that answers `--version` like the script says; it goes first on the PATH of the CLI. */
function fakeClaude(script: string): string {
  const bin = mkdtempSync(join(home, 'bin-'));
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return bin;
}
const freePort = (): Promise<number> =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = portOf(s);
      s.close(() => res(p));
    });
  });

test('doctor reports every check and exits 0 when only optional ones fail', { timeout: 60_000 }, async () => {
  const free = await freePort();
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      port: free,
      ollamaUrl: 'http://127.0.0.1:1',
      profiles: [{ id: 'p', label: 'P', type: 'claude', color: 1, secretRef: 'keychain:ezai/p' }],
    }),
  );
  const r = await cli(['doctor'], { env: { PATH: `${fakeClaude('echo "9.9.9 (fake claude)"')}${delimiter}${process.env.PATH ?? ''}` } });
  assert.match(r.out, new RegExp(`^✓ node: v${reEsc(process.versions.node)} `, 'm'));
  assert.match(r.out, /^✓ claude binary: 9\.9\.9 \(fake claude\)$/m);
  assert.match(r.out, /^✗ ollama: .*\[optional\]$/m);
  assert.match(r.out, /^✗ token p: .*\[optional\]$/m);
  assert.match(r.out, new RegExp(`^✓ port: ${free} is free$`, 'm'));
  assert.doesNotMatch(r.out, /critical check/);
  assert.equal(r.code, 0);
});

test('doctor exits 1 when claude does not run', { timeout: 60_000 }, async () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port: await freePort(), ollamaUrl: 'http://127.0.0.1:1', profiles: [] }));
  const r = await cli(['doctor'], { env: { PATH: `${fakeClaude('exit 3')}${delimiter}${process.env.PATH ?? ''}` } });
  assert.match(r.out, /^✗ claude binary: claude not found or not runnable/m);
  assert.match(r.out, /^1 critical check\(s\) failed$/m);
  assert.equal(r.code, 1);
});

test('doctor fails when the port is taken by another process', { timeout: 60_000 }, async () => {
  const srv = createServer();
  const port: number = await new Promise((res) => srv.listen(0, '127.0.0.1', () => res(portOf(srv))));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, ollamaUrl: 'http://127.0.0.1:1', profiles: [] }));
  const r = await cli(['doctor']);
  srv.close();
  assert.match(r.out, /✗ port: .*in use/);
  assert.equal(r.code, 1);
});

test('the CLI runs when it is started, also through a link under another name, and not when a script imports it', async () => {
  const run = (script: string): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [script, 'no-such-command'], {
        env: { ...process.env, EZAI_HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      p.stdout.on('data', (d) => {
        out += d;
      });
      p.stderr.on('data', (d) => {
        out += d;
      });
      p.on('error', reject);
      p.on('close', (code) => resolve({ code, out }));
    });
  // as npm links the bin: a name without `cli` in it
  const link = join(home, 'ezai-link');
  symlinkSync(CLI, link);
  const linked = await run(link);
  assert.equal(linked.code, 2, linked.out);
  assert.match(linked.out, /unknown command: no-such-command/);
  // a script whose own name ends in cli.ts
  const script = join(home, 'my-cli.ts');
  writeFileSync(script, `await import(${JSON.stringify(pathToFileURL(CLI).href)});\nconsole.log('imported only');\n`);
  assert.deepEqual(await run(script), { code: 0, out: 'imported only\n' });
});

test('an unknown command is refused in English with the list of commands, exit code 2', async () => {
  const r = await cli(['frobnicate']);
  assert.equal(r.code, 2);
  assert.match(r.err, /^unknown command: frobnicate\navailable: .*\bstart\b.*\bdoctor\b/);
  assert.equal(r.out, '');
});

test('help, --help and -h print the commands a user runs and no internal one; --version prints the version of package.json', async () => {
  const help = await cli(['help']);
  assert.deepEqual({ code: help.code, err: help.err }, { code: 0, err: '' });
  assert.match(help.out, /^usage: ezai \[command\]\n/);
  const listed = [...help.out.matchAll(/^ {2}([a-z]+)/gm)].map((m) => m[1]);
  assert.deepEqual(listed, ['start', 'stop', 'status', 'open', 'desktop', 'token', 'profile', 'service', 'doctor', 'help']);
  // every command it names exists
  const known = (await cli(['frobnicate'])).err;
  for (const name of listed.slice(0, -1)) assert.match(known, new RegExp(`\\b${name}\\b`), name);
  assert.doesNotMatch(help.out, /preflight/);
  for (const flag of ['--help', '-h']) assert.deepEqual(await cli([flag]), help, flag);

  const version = await cli(['--version']);
  const pkg: { version: string } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(version, { code: 0, out: `${pkg.version}\n`, err: '' });
});

test('profile test of a ChatGPT account that is not signed in points to Accounts', async () => {
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ port: 1, ollamaUrl: 'http://127.0.0.1:1', profiles: [{ id: 'gpt', label: 'GPT', type: 'chatgpt', color: 2 }] }),
  );
  // any executable stands in for the Codex CLI: the check only looks whether it is installed
  const r = await cli(['profile', 'test', 'gpt'], { env: { EZAI_CODEX_BIN: process.execPath } });
  assert.equal(r.out.trim(), '✗ not signed in (sign in under Accounts in the app)');
  assert.equal(r.code, 1);
});

test('profile test of an API account: a local server needs no key, a provider that needs one fails without it', async () => {
  const api = { type: 'api', color: 3, protocol: 'openai', codeProtocol: 'openai' };
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      port: 1,
      ollamaUrl: 'http://127.0.0.1:1',
      profiles: [
        { ...api, id: 'studio', label: 'Studio', preset: 'lmstudio', secretRef: 'keychain:ezai/studio' },
        { ...api, id: 'groq', label: 'Groq', preset: 'groq', secretRef: 'keychain:ezai/groq' },
      ],
    }),
  );
  const local = await cli(['profile', 'test', 'studio']);
  assert.deepEqual([local.out.trim(), local.code], ['✓ no key needed (http://127.0.0.1:1234/v1)', 0]);
  const remote = await cli(['profile', 'test', 'groq']);
  assert.deepEqual([remote.out.trim(), remote.code], ['✗ no API key stored', 1]);
});

test('start refuses a --port that is not a port number, before anything starts', async () => {
  for (const [args, got] of [
    [['--port', 'abc'], '"abc"'],
    [['--port', '70000'], '"70000"'],
    [['--port', '0'], '"0"'],
    [['--port'], 'nothing'],
  ] as const) {
    const r = await cli(['start', ...args]);
    assert.equal(r.code, 1);
    assert.equal(r.err.trim(), `--port needs a port number from 1 to 65535, got ${got}`);
    assert.equal(r.out, '');
  }
});

test('preflight starts this code on a throwaway home and reports ok', { timeout: 60_000 }, async () => {
  const r = await cli(['preflight']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), 'preflight ok');
  // nothing of it lands in the real home
  assert.ok(!existsSync(join(home, 'ezai.db')));
});

test('start --background returns once the daemon answers, leaves it running, and ezai stop ends it', { timeout: 60_000 }, async () => {
  const port = await freePort();
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, ollamaUrl: 'http://127.0.0.1:1', profiles: [] }));
  const started = await cli(['start', '--background']);
  try {
    assert.equal(started.code, 0, started.err);
    assert.match(started.out, new RegExp(`running in the background on http://127\\.0\\.0\\.1:${port}`));
    // the command has ended; the daemon has not
    const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((x) => x.json());
    assert.equal(health.ok, true);
    const lock = JSON.parse(readFileSync(join(home, 'daemon.lock'), 'utf8'));
    assert.equal(typeof lock.supervisor, 'number');
    const again = await cli(['start', '--background']);
    assert.equal(again.code, 1);
    assert.match(again.err, /already running/);
    assert.match(readFileSync(join(home, 'logs', 'daemon.log'), 'utf8'), /ezAI is running on/);
  } finally {
    const stopped = await cli(['stop']);
    assert.equal(stopped.code, 0, stopped.err);
  }
  assert.equal(existsSync(join(home, 'daemon.lock')), false);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`));
});

test('start runs the daemon under the supervisor and SIGTERM stops both', { timeout: 60_000 }, async () => {
  const probe = createServer();
  const port: number = await new Promise((res) => probe.listen(0, '127.0.0.1', () => res(portOf(probe))));
  await new Promise((res) => probe.close(res));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, ollamaUrl: 'http://127.0.0.1:1', profiles: [] }));
  const p = spawn(process.execPath, [CLI, 'start'], { env: { ...process.env, EZAI_HOME: home, EZAI_SECRETS: 'file' }, stdio: 'ignore' });
  const exited = new Promise<number | null>((res) => p.on('close', (code) => res(code)));
  try {
    let health: { ok?: boolean; rev?: unknown } = {};
    for (let i = 0; i < 300 && !health.ok; i++) {
      health = await fetch(`http://127.0.0.1:${port}/healthz`)
        .then((x) => x.json())
        .catch(() => ({}));
      if (!health.ok) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(health.ok, true);
    assert.ok(health.rev === null || typeof health.rev === 'string');
    // the daemon is another process than the one started here: the supervisor's child
    const status = await cli(['status']);
    assert.match(status.out, new RegExp(`running .* on ${port}`));
    // a second start, with or without the supervisor, ends at the lock and leaves the home as it is
    const config = readFileSync(join(home, 'config.json'), 'utf8');
    for (const command of ['start', 'daemon']) {
      const second = await cli([command]);
      assert.equal(second.code, 1, command);
      assert.match(second.err, /^ezAI is already running on .* \(pid \d+\)\. Stop it first/, command);
    }
    // the daemon would save its own copy of the config over a change made behind its back
    for (const args of [
      ['add', 'late', '--type', 'ollama'],
      ['remove', 'late'],
    ]) {
      const refused = await cli(['profile', ...args]);
      assert.equal(refused.code, 1);
      assert.match(refused.err, /^ezAI is running \(pid \d+\)/);
    }
    assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), config);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`).then((x) => x.json())).ok, true);
  } finally {
    p.kill('SIGTERM');
  }
  assert.equal(await exited, 0);
  // the daemon went with it: the port is free again
  await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`));
  assert.equal(existsSync(join(home, 'daemon.lock')), false);
});

test('status, service status and doctor find a daemon that listens on ::1', { timeout: 60_000 }, async (t) => {
  const probe = createServer();
  const port = await new Promise<number | null>((res) => {
    probe.once('error', () => res(null));
    probe.listen(0, '::1', () => res(portOf(probe)));
  });
  if (port === null) return t.skip('no IPv6 loopback on this machine');
  await new Promise((res) => probe.close(res));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, bind: '::1', ollamaUrl: 'http://127.0.0.1:1', profiles: [] }));
  const p = spawn(process.execPath, [CLI, 'start', '--foreground'], {
    env: { ...process.env, EZAI_HOME: home, EZAI_SECRETS: 'file' },
    stdio: 'ignore',
  });
  const exited = new Promise<number | null>((res) => p.on('close', (code) => res(code)));
  try {
    let status = await cli(['status']);
    for (let i = 0; i < 300 && status.code !== 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      status = await cli(['status']);
    }
    assert.match(status.out, new RegExp(`^running \\(v.*\\) on ${port}`));
    await cli(['service', 'install']);
    assert.match((await cli(['service', 'status'])).out, new RegExp(`daemon: running \\(v.*\\) on ${port}`));
    await cli(['service', 'uninstall']);
    assert.match((await cli(['doctor'])).out, new RegExp(`^✓ port: ${port}: ezai daemon running`, 'm'));
    assert.match((await cli(['token', '--rotate'])).err, /closed every connection made with the old token/);
  } finally {
    p.kill('SIGTERM');
  }
  assert.equal(await exited, 0);
});

// the stand-in is a macOS app bundle; elsewhere the command starts Electron itself
test('desktop hands the app the URL of the daemon on the configured bind and port', { skip: process.platform !== 'darwin' }, async () => {
  const desktopHome = mkdtempSync(join(tmpdir(), 'ezai-cli-desktop-'));
  try {
    writeFileSync(join(desktopHome, 'config.json'), JSON.stringify({ port: 8899, bind: '0.0.0.0', profiles: [] }));
    // a ready-made app bundle with a current stamp, so the command starts this script instead of Electron
    const root = fileURLToPath(new URL('../../', import.meta.url));
    // requiring the package fetches the Electron binary on first use, as desktop/bundle.cjs does
    createRequire(import.meta.url)(join(root, 'node_modules', 'electron'));
    const version = readFileSync(join(root, 'node_modules', 'electron', 'dist', 'version'), 'utf8').trim();
    const iconSize = readFileSync(join(root, 'desktop', 'assets', 'icon.icns')).length;
    const macos = join(desktopHome, 'ezAI.app', 'Contents', 'MacOS');
    mkdirSync(macos, { recursive: true });
    const seen = join(desktopHome, 'seen-url');
    writeFileSync(join(macos, 'ezAI'), `#!/bin/sh\nprintf '%s' "$EZAI_URL" > "${seen}.tmp" && mv "${seen}.tmp" "${seen}"\n`);
    chmodSync(join(macos, 'ezAI'), 0o755);
    writeFileSync(join(desktopHome, 'ezAI.app.stamp'), `${version}|${iconSize}|mic`);

    const r = await cli(['desktop'], { env: { EZAI_HOME: desktopHome, EZAI_URL: 'http://127.0.0.1:7777' } });
    assert.equal(r.code, 0, r.err);
    for (let i = 0; i < 100 && !existsSync(seen); i++) await new Promise((res) => setTimeout(res, 50));
    assert.equal(readFileSync(seen, 'utf8'), 'http://127.0.0.1:8899');
  } finally {
    rmSync(desktopHome, { recursive: true, force: true });
  }
});
