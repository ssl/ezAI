// What one Playwright run shares between the config, the e2e daemon and the specs: free ports and a folder of its own.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// below the ephemeral range (49152 and up on macOS), so the OS does not hand a picked port to another process before the run binds it
const FREE_PORTS = `
const { createServer } = require('node:net');
const free = (port) => new Promise((done) => {
  const s = createServer().once('error', () => done(false)).listen(port, '127.0.0.1', () => s.close(() => done(true)));
});
(async () => {
  const ports = [];
  while (ports.length < 5) {
    const port = 20000 + Math.floor(Math.random() * 29000);
    if (!ports.includes(port) && (await free(port))) ports.push(port);
  }
  console.log(ports.join(' '));
})();`;

// the config loads once in the runner and again in every worker; only the first load picks, the rest inherit
if (!process.env.EZAI_E2E_DIR) {
  const [port, ollama, cdp, phone, api] = execFileSync(process.execPath, ['-e', FREE_PORTS], { encoding: 'utf8' }).trim().split(' ');
  if (!port || !ollama || !cdp || !phone || !api) throw new Error('could not find free ports for the e2e run');
  process.env.EZAI_E2E_PORT = port;
  process.env.EZAI_E2E_OLLAMA_PORT = ollama;
  process.env.EZAI_E2E_CDP_PORT = cdp;
  process.env.EZAI_E2E_PHONE_PORT = phone;
  process.env.EZAI_E2E_API_PORT = api;
  process.env.EZAI_E2E_DIR = join(tmpdir(), `ezai-e2e-${randomBytes(6).toString('hex')}`);
}

/** The run's folder; the e2e daemon creates it and removes it when it stops. */
export const E2E_DIR = String(process.env.EZAI_E2E_DIR);
/** Where the stand-in Tailscale CLI of the run keeps its state (daemon/test/fakes/fake-tailscale.ts). */
export const TAILSCALE_DIR = join(E2E_DIR, 'tailscale');
/** What Chromium's fake microphone plays in the live dictation specs; the e2e daemon writes it. */
export const E2E_SPEECH_WAV = join(E2E_DIR, 'speech.wav');
export const E2E_PORT = Number(process.env.EZAI_E2E_PORT);
export const OLLAMA_STUB_PORT = Number(process.env.EZAI_E2E_OLLAMA_PORT);
export const CDP_PORT = Number(process.env.EZAI_E2E_CDP_PORT);
/** The HTTPS address a phone uses, as a private network such as Tailscale would serve the app. */
export const PHONE_PORT = Number(process.env.EZAI_E2E_PHONE_PORT);
export const PHONE_ORIGIN = `https://ezai-phone.test:${PHONE_PORT}`;
/** A pay-per-token API provider: the fake one of daemon/test/fakes/fake-provider.ts, reached through this port. */
export const API_STUB_PORT = Number(process.env.EZAI_E2E_API_PORT);
export const API_STUB_URL = `http://127.0.0.1:${API_STUB_PORT}`;
export const API_STUB_KEY = 'sk-or-e2e-0123456789';
/** What its /models lists, in OpenRouter's shape: one model for code, one without tools. */
export const API_STUB_MODELS = {
  data: [
    {
      id: 'stub/coder',
      name: 'Stub Coder',
      context_length: 131_072,
      supported_parameters: ['tools', 'temperature'],
      architecture: { input_modalities: ['text', 'image'] },
    },
    { id: 'stub/chatty', name: 'Stub Chatty', context_length: 131_072, supported_parameters: ['temperature'] },
  ],
};
export const E2E_HOST = `127.0.0.1:${E2E_PORT}`;
export const E2E_URL = `http://${E2E_HOST}`;
export const OLLAMA_STUB_URL = `http://127.0.0.1:${OLLAMA_STUB_PORT}`;
/** Where the e2e daemon writes its token and work folder for the specs. */
export const E2E_INFO_FILE = join(E2E_DIR, 'e2e.json');

/** The variables a child process needs to land on the same run. */
export const e2eEnv = () => ({
  EZAI_E2E_DIR: E2E_DIR,
  EZAI_E2E_PORT: String(E2E_PORT),
  EZAI_E2E_OLLAMA_PORT: String(OLLAMA_STUB_PORT),
  EZAI_E2E_CDP_PORT: String(CDP_PORT),
  EZAI_E2E_PHONE_PORT: String(PHONE_PORT),
  EZAI_E2E_API_PORT: String(API_STUB_PORT),
});
