// An isolated daemon for Playwright: temp home, file secrets, fake runtimes.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import {
  API_STUB_KEY,
  API_STUB_MODELS,
  API_STUB_PORT,
  API_STUB_URL,
  E2E_DIR,
  E2E_INFO_FILE,
  E2E_PORT,
  OLLAMA_STUB_PORT,
  OLLAMA_STUB_URL,
  PHONE_ORIGIN,
  TAILSCALE_DIR,
} from './env.ts';

const E2E_TOKEN = 'e2e-test-token-0123456789abcdef';

// Ollama stub. POST /__ctl {up, models, show, resetUpdate} controls it and answers with the names pulled so far; while down, every
// API call gets a reset connection. A pull streams progress, then adds the model.
// `show` maps a model to what /api/show reports; a model not in it has tools and a large context.
let ollamaUp = false;
let stubModels: string[] = [];
let stubShow: Record<string, { capabilities: string[]; contextLength: number }> = {};
const stubPulls: string[] = [];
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
      if (j.show && typeof j.show === 'object') stubShow = j.show;
      if (j.resetUpdate === true) resetUpdate();
      res.end(JSON.stringify({ up: ollamaUp, models: stubModels, pulls: stubPulls }));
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
    if (url === '/api/show') {
      const { model } = JSON.parse(body || '{}');
      const facts = stubShow[model] ?? { capabilities: ['completion', 'tools'], contextLength: 131_072 };
      return json({ capabilities: facts.capabilities, model_info: { 'stub.context_length': facts.contextLength } });
    }
    if (url === '/api/delete') {
      const { model } = JSON.parse(body || '{}');
      stubModels = stubModels.filter((m) => m !== model);
      return json({});
    }
    if (url === '/api/generate') return json({ done: true });
    if (url === '/api/pull') {
      const { model } = JSON.parse(body || '{}');
      stubPulls.push(model);
      res.write(`${JSON.stringify({ status: 'pulling abc', completed: 40, total: 100 })}\n`);
      setTimeout(() => {
        const full = model.includes(':') ? model : `${model}:latest`;
        if (!stubModels.includes(full)) stubModels.push(full);
        res.end(`${JSON.stringify({ status: 'success' })}\n`);
      }, 600);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
});
await new Promise<void>((r) => stub.listen(OLLAMA_STUB_PORT, '127.0.0.1', () => r()));

// API stub: the fake provider, reached through the run's own port. POST /__ctl takes a Partial<FakeProviderState>.
const { startFakeProvider } = await import('../daemon/test/fakes/fake-provider.ts');
const fakeApi = await startFakeProvider({ key: API_STUB_KEY, models: API_STUB_MODELS });
const apiStub = createServer((req, res) => {
  if (req.url === '/__ctl') {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      fakeApi.set(JSON.parse(body || '{}'));
      res.end('{}');
    });
    return;
  }
  const fwd = request(`${fakeApi.url}${req.url ?? '/'}`, { method: req.method, headers: req.headers }, (up) => {
    res.writeHead(up.statusCode ?? 502, up.headers);
    up.pipe(res);
  });
  fwd.on('error', () => res.destroy());
  res.on('close', () => fwd.destroy()); // a cancelled stream reaches the provider
  req.pipe(fwd);
});
await new Promise<void>((r) => apiStub.listen(API_STUB_PORT, '127.0.0.1', () => r()));

const home = join(E2E_DIR, 'home');
const work = join(home, 'work');
mkdirSync(work, { recursive: true, mode: 0o700 });
// Playwright may stop this process without a signal it can catch; the global teardown removes the folder as well
const removeRunFolder = () => rmSync(E2E_DIR, { recursive: true, force: true });
process.on('exit', removeRunFolder);
process.env.EZAI_HOME = home;
process.env.EZAI_SECRETS = 'file';
// Startup in Settings: a plist and a unit in the run's folder, no launchctl, a systemctl that remembers only enable
const startupBin = join(E2E_DIR, 'bin');
mkdirSync(startupBin, { recursive: true });
writeFileSync(
  join(startupBin, 'systemctl'),
  `#!/bin/sh\ncase "$*" in\n  *" enable "*) touch "${E2E_DIR}/enabled" ;;\n  *" disable "*) rm -f "${E2E_DIR}/enabled" ;;\n  *is-enabled*) [ -f "${E2E_DIR}/enabled" ] && echo enabled && exit 0; echo disabled; exit 1 ;;\nesac\n`,
  { mode: 0o755 },
);
process.env.PATH = `${startupBin}:${process.env.PATH}`;
process.env.EZAI_LAUNCHD_DIR = join(E2E_DIR, 'launchd');
process.env.EZAI_LAUNCHD_DRYRUN = '1';
process.env.EZAI_SYSTEMD_DIR = join(E2E_DIR, 'systemd');
// Phone access in Settings: a stand-in Tailscale that is signed in, never this machine's
mkdirSync(TAILSCALE_DIR, { recursive: true });
const { fakeTailscale } = await import('../daemon/test/fakes/fake-tailscale.ts');
process.env.EZAI_TAILSCALE = fakeTailscale(TAILSCALE_DIR).bin;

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
  {
    id: 'router',
    label: 'Router',
    type: 'api',
    color: 5,
    secretRef: 'keychain:ezai/router',
    preset: 'openrouter',
    protocol: 'openai',
    baseUrl: `${API_STUB_URL}/api/v1`,
    codeProtocol: 'anthropic',
    codeBaseUrl: `${API_STUB_URL}/api`,
  },
];
saveConfig(config);
const secrets = createSecrets();
await secrets.set('keychain:ezai/personal', 'dummy-token-1');
await secrets.set('keychain:ezai/work', 'dummy-token-2');
await secrets.set('keychain:ezai/router', API_STUB_KEY);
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

// skills.sh and GitHub: one search answer and one repository with a skill and a script
const { startFakeSkillHub, skillMd } = await import('../daemon/test/fakes/fake-skill-hub.ts');
const skillHub = await startFakeSkillHub();
skillHub.search = { query: '', skills: [{ source: 'acme/tools', skillId: 'release-notes', name: 'release-notes', installs: 4321 }] };
skillHub.repos['acme/tools'] = {
  'skills/release-notes/SKILL.md': skillMd('release-notes', 'Write release notes', 'Group the changes by area.'),
  'skills/release-notes/scripts/changes.sh': 'git log --oneline\n',
};

// the Ollama registry has every tag of the catalog; the computer is a 24 GB Mac
const { MODEL_CATALOG } = await import('../daemon/src/lib/model-catalog-data.ts');
const { fakeMac, startFakeRegistry } = await import('../daemon/test/fakes/fake-registry.ts');
const registry = await startFakeRegistry(
  Object.fromEntries(MODEL_CATALOG.map((m) => [m.name.includes(':') ? m.name : `${m.name}:latest`, m.size])),
);

// whisper.cpp models from a stand-in for Hugging Face; the fake whisper-cli takes a moment, so the spinner can be seen
const { startFakeWhisperModels } = await import('../daemon/test/fakes/fake-whisper-models.ts');
const whisperModels = await startFakeWhisperModels({ base: 256 * 1024, small: 512 * 1024, 'large-v3-turbo': 768 * 1024 });
process.env.EZAI_FAKE_WHISPER_MS = '400';

const d = await startDaemon({
  config,
  port: E2E_PORT,
  logger: silentLogger,
  engines: {
    ...fakeEngines({ chat: true }),
    skillHub: skillHub.urls,
    modelRegistry: registry.url,
    hardware: async () => fakeMac(24),
    whisper: { url: whisperModels.url, models: whisperModels.models },
  },
  update: { run: updateRun, root: home },
});
// the specs assert English texts; a fresh daemon would follow the locale of the machine
d.app.db
  .prepare("INSERT INTO kv (key, value, updated_at) VALUES ('settings', ?, ?)")
  .run(JSON.stringify({ language: 'en' }), new Date().toISOString());
console.log(`ezai e2e daemon on ${d.url} home=${home}`);
const stop = async () => {
  await d.stop();
  await fakeApi.close();
  await skillHub.close();
  await registry.close();
  await whisperModels.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
