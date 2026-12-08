// An isolated daemon for Playwright: temp home, file secrets, fake runtimes.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { E2E_DIR, E2E_INFO_FILE, E2E_PORT, OLLAMA_STUB_PORT, OLLAMA_STUB_URL, PHONE_ORIGIN } from './env.ts';

const E2E_TOKEN = 'e2e-test-token-0123456789abcdef';

// Ollama stub. POST /__ctl {up, models, resetUpdate} controls it; while down, every API call gets a reset connection.
let ollamaUp = false;
let stubModels: string[] = [];
let resetUpdate = () => {};
const stub = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => {
    body += d;
  });
  req.on('end', () => {
    const url = req.url ?? '/';
    if (url === '/__ctl') {
      const j = JSON.parse(body || '{}');
      if (typeof j.up === 'boolean') ollamaUp = j.up;
      if (Array.isArray(j.models)) stubModels = j.models;
      if (j.resetUpdate === true) resetUpdate();
      res.end(JSON.stringify({ up: ollamaUp, models: stubModels }));
      return;
    }
    if (!ollamaUp) {
      req.socket.destroy();
      return;
    }
    const json = (o: unknown) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(o));
    };
    if (url === '/api/version') return json({ version: '0.0.0-stub' });
    if (url === '/api/tags')
      return json({
        models: stubModels.map((name) => ({
          name,
          size: 1_000_000_000,
          modified_at: new Date().toISOString(),
          details: { family: 'stub', parameter_size: '1B', quantization_level: 'Q4' },
        })),
      });
    if (url === '/api/ps') return json({ models: [] });
    if (url === '/api/delete') {
      const { model } = JSON.parse(body || '{}');
      stubModels = stubModels.filter((m) => m !== model);
      return json({});
    }
    if (url === '/api/generate') return json({ done: true });
    res.statusCode = 404;
    res.end();
  });
});
await new Promise<void>((r) => stub.listen(OLLAMA_STUB_PORT, '127.0.0.1', () => r()));

const home = join(E2E_DIR, 'home');
const work = join(home, 'work');
mkdirSync(work, { recursive: true, mode: 0o700 });
// Playwright may stop this process without a signal it can catch; the global teardown removes the folder as well
const removeRunFolder = () => rmSync(E2E_DIR, { recursive: true, force: true });
process.on('exit', removeRunFolder);
process.env.EZAI_HOME = home;
process.env.EZAI_SECRETS = 'file';

const { defaultConfig, saveConfig } = await import('../daemon/src/core/config.ts');
const { createSecrets } = await import('../daemon/src/core/secrets.ts');
const { startDaemon } = await import('../daemon/src/daemon.ts');
const { silentLogger } = await import('../daemon/src/core/app.ts');
const { fakeEngines } = await import('../daemon/test/fakes/index.ts');
const { fakeGit } = await import('../daemon/test/fakes/fake-git.ts');

const config = defaultConfig(E2E_PORT);
config.fileRoots = [work];
config.ollamaUrl = OLLAMA_STUB_URL;
config.claudeConfigDir = join(home, 'claude');
config.allowedOrigins.push(PHONE_ORIGIN);
config.profiles = [
  { id: 'personal', label: 'Personal', type: 'claude', color: 1, secretRef: 'keychain:ezai/personal' },
  { id: 'work', label: 'Work', type: 'claude', color: 2, secretRef: 'keychain:ezai/work' },
  { id: 'local', label: 'Local', type: 'ollama', color: 4 },
];
saveConfig(config);
const secrets = createSecrets();
await secrets.set('keychain:ezai/personal', 'dummy-token-1');
await secrets.set('keychain:ezai/work', 'dummy-token-2');
writeFileSync(join(home, 'token'), `${E2E_TOKEN}\n`, { mode: 0o600 });
writeFileSync(E2E_INFO_FILE, JSON.stringify({ token: E2E_TOKEN, work }), { mode: 0o600 });

// Scripted update: a fake checkout 2 commits behind origin/main, whose apply is web-only so the daemon keeps running.
const UPDATE_COMMITS = [
  { sha: 'c0ffee0000000000000000000000000000000002', subject: 'Show the update panel' },
  { sha: 'c0ffee0000000000000000000000000000000001', subject: 'Fix the sidebar badge' },
];
const git = fakeGit({ incoming: UPDATE_COMMITS, changed: ['web/app.js'] });
resetUpdate = git.reset;
const { run: gitRun } = git;
const updateRun: typeof gitRun = async (cmd, args, opts) => {
  if (args.includes('merge') || args.includes('preflight')) await new Promise((r) => setTimeout(r, 300));
  return gitRun(cmd, args, opts);
};

const d = await startDaemon({
  config,
  port: E2E_PORT,
  logger: silentLogger,
  engines: fakeEngines({ chat: true }),
  update: { run: updateRun, root: home },
});
// the specs assert English texts; a fresh daemon would follow the locale of the machine
d.app.db
  .prepare("INSERT INTO kv (key, value, updated_at) VALUES ('settings', ?, ?)")
  .run(JSON.stringify({ language: 'en' }), new Date().toISOString());
console.log(`ezai e2e daemon on ${d.url} home=${home}`);
const stop = async () => {
  await d.stop();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
