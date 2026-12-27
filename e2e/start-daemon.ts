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
  E2E_SPEECH_WAV,
  OLLAMA_STUB_PORT,
  OLLAMA_STUB_URL,
  PHONE_ORIGIN,
  TAILSCALE_DIR,
} from './env.ts';

/** A mono 16 kHz WAV: `loud` seconds of a 300 Hz tone, then `quiet` seconds of nothing. */
function speechWav(loud = 2, quiet = 3): Buffer {
  const rate = 16_000;
  const samples = (loud + quiet) * rate;
  const b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < loud * rate; i++) b.writeInt16LE(Math.round(Math.sin((i * 2 * Math.PI * 300) / rate) * 12_000), 44 + i * 2);
  return b;
}

const E2E_TOKEN = 'e2e-test-token-0123456789abcdef';

// Ollama stub. POST /__ctl {up, models, show, resetUpdate, live} controls it (`live` switches live dictation on the host on with
// the sentences it hears, or off with null) and answers with the names pulled so far; while down, every
// API call gets a reset connection. A pull streams progress, then adds the model.
// `show` maps a model to what /api/show reports; a model not in it has tools and a large context.
let ollamaUp = false;
let stubModels: string[] = [];
let stubShow: Record<string, { capabilities: string[]; contextLength: number }> = {};
const stubPulls: string[] = [];
let resetUpdate = () => {};
let setLive: (sentences: string[] | null) => void = () => {};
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
      if (Array.isArray(j.live) || j.live === null) setLive(j.live);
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

// Hugging Face and the image engine: a stand-in with small files; a picture takes a moment, so its steps can be seen
const { startFakeHub } = await import('../daemon/test/fakes/fake-hub.ts');
const hub = await startFakeHub();
hub.chunkDelayMs = 40;

const d = await startDaemon({
  config,
  port: E2E_PORT,
  logger: silentLogger,
  engines: {
    ...fakeEngines({ chat: true }),
    // off until a spec switches it on, so the microphone takes the routes the other specs expect
    liveSpeech: null,
    skillHub: skillHub.urls,
    modelRegistry: registry.url,
    hardware: async () => fakeMac(24),
    images: { hub: hub.url, families: hub.families, build: hub.build },
    whisper: { url: whisperModels.url, models: whisperModels.models },
  },
  update: { run: updateRun, root: home },
});
// the specs assert English texts; a fresh daemon would follow the locale of the machine
d.app.db
  .prepare("INSERT INTO kv (key, value, updated_at) VALUES ('settings', ?, ?)")
  .run(JSON.stringify({ language: 'en' }), new Date().toISOString());
const { fakeLiveSpeech } = await import('../daemon/test/fakes/fake-live-speech.ts');
const liveSpeech = fakeLiveSpeech();
setLive = (sentences) => {
  if (sentences) liveSpeech.sentences = sentences;
  d.app.engines.liveSpeech = sentences ? liveSpeech : null;
};
// what Chromium's fake microphone plays for the live dictation specs: two seconds of a tone, three of silence, again and again
writeFileSync(E2E_SPEECH_WAV, speechWav());
console.log(`ezai e2e daemon on ${d.url} home=${home}`);
const stop = async () => {
  await d.stop();
  await fakeApi.close();
  await skillHub.close();
  await registry.close();
  await whisperModels.close();
  await hub.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
