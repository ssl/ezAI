import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { API_PRESET_IDS, type ApiPresetId, type ApiProtocol, type CodexWireApi, type ProfileType } from '../../../protocol/index.ts';
import { S, type Schema, validate } from '../../../protocol/schema.ts';
import { errText } from '../lib/errors.ts';

export interface ProfileConfig {
  id: string;
  label: string;
  type: ProfileType;
  color: number;
  secretRef?: string; // e.g. "keychain:ezai/personal"
  linked?: boolean; // chatgpt/google: the client reported a working login
  isolated?: boolean; // own CLAUDE_CONFIG_DIR instead of the shared one
  env?: Record<string, string>; // non-secret env vars for Claude Code
  additionalDirectories?: string[]; // extra dirs (inside fileRoots)
  // api only; protocol, codeProtocol and codeBaseUrl are copied from the preset at creation, so a later preset change moves no engine
  preset?: ApiPresetId;
  protocol?: ApiProtocol;
  baseUrl?: string;
  codeProtocol?: ApiProtocol;
  codeBaseUrl?: string;
  wireApi?: CodexWireApi;
  code?: false; // the server offers no API a code engine can use
  models?: string[]; // added by hand
  images?: boolean; // the user's word on images, over the model list
  thinking?: boolean; // false: chat asks for no thinking
  daybreak?: boolean; // chatgpt: sessions ask for Daybreak unless they say otherwise
}

export interface Config {
  port: number;
  bind: string;
  allowedOrigins: string[];
  fileRoots: string[];
  claudeConfigDir: string;
  ollamaUrl: string;
  profiles: ProfileConfig[];
  /** Open the desktop app when ezAI starts at login. */
  openDesktop?: boolean;
  /** Settings › Computer use: sessions that switch it on may operate this Mac's mouse and keyboard. */
  computerUse?: boolean;
  /** Settings › Phone access. `origin` is the entry of `allowedOrigins` ezAI added itself, the only one it removes again. */
  tailscale?: TailscaleConfig;
}

export interface TailscaleConfig {
  serve: boolean;
  funnel: boolean;
  origin?: string;
}

/** EZAI_HOME overrides ~/.ezai (used by tests). */
export function ezaiHome(): string {
  return resolve(process.env.EZAI_HOME ?? join(homedir(), '.ezai'));
}

/** Creates the home when it is missing and makes it private (700) when it is not: the desktop app or a hand may have made it first. */
export function ensureHome(): string {
  const home = ezaiHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  return home;
}

export function expandHome(p: string): string {
  return p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

export function defaultConfig(port = 7777): Config {
  return {
    port,
    bind: '127.0.0.1',
    allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`],
    fileRoots: ['~/Projects'],
    claudeConfigDir: join(ezaiHome(), 'claude'),
    ollamaUrl: 'http://127.0.0.1:11434',
    profiles: [{ id: 'local', label: 'Local', type: 'ollama', color: 4 }],
  };
}

/** Skills available to every ezAI session: the shared ~/.agents/skills (one folder per skill, with a SKILL.md). Tests (EZAI_HOME) get their own. */
export function skillsDir(): string {
  if (process.env.EZAI_SKILLS_DIR) return resolve(process.env.EZAI_SKILLS_DIR);
  return process.env.EZAI_HOME ? join(ezaiHome(), 'skills') : join(homedir(), '.agents', 'skills');
}

/** Skills installed from skills.sh or GitHub wait here, switched off, until first turned on: Codex outside ezAI reads ~/.agents/skills itself. */
export function stagedSkillsDir(): string {
  return join(ezaiHome(), 'skills-staged');
}

function configPath(): string {
  return join(ezaiHome(), 'config.json');
}

const PROFILE_TYPES = ['claude', 'chatgpt', 'google', 'ollama', 'api'] as const satisfies readonly ProfileType[];
const API_PROTOCOLS = ['anthropic', 'openai'] as const satisfies readonly ApiProtocol[];
const WIRE_APIS = ['responses', 'chat'] as const satisfies readonly CodexWireApi[];
const strings: Schema = { type: 'array', items: S.str(), optional: true };
/** Every field may be left out (the defaults fill in) and unknown fields are kept, but a known field must have its type. */
const CONFIG_SCHEMA: Schema = S.obj(
  {
    port: S.optInt({ minimum: 0, maximum: 65535 }),
    bind: S.optStr({ minLength: 1 }),
    allowedOrigins: strings,
    fileRoots: strings,
    claudeConfigDir: S.optStr({ minLength: 1 }),
    ollamaUrl: S.optStr({ minLength: 1 }),
    openDesktop: S.optBool(),
    computerUse: S.optBool(),
    tailscale: { ...S.obj({ serve: S.bool(), funnel: S.bool(), origin: S.optStr() }, true), optional: true },
    profiles: {
      type: 'array',
      optional: true,
      items: S.obj(
        {
          id: S.str({ minLength: 1 }),
          label: S.str(),
          type: S.str({ enum: PROFILE_TYPES }),
          color: { type: 'number' },
          secretRef: S.optStr(),
          linked: S.optBool(),
          isolated: S.optBool(),
          env: { type: 'object', additional: S.str(), optional: true },
          additionalDirectories: strings,
          preset: S.optStr({ enum: API_PRESET_IDS }),
          protocol: S.optStr({ enum: API_PROTOCOLS }),
          baseUrl: S.optStr(),
          codeProtocol: S.optStr({ enum: API_PROTOCOLS }),
          codeBaseUrl: S.optStr(),
          wireApi: S.optStr({ enum: WIRE_APIS }),
          code: S.optBool(),
          models: strings,
          images: S.optBool(),
          thinking: S.optBool(),
          daybreak: S.optBool(),
        },
        true,
      ),
    },
  },
  true,
);

/** A broken config stops the start with the file and the field in the message. */
export function parseConfig(text: string, file: string): Partial<Config> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${errText(e)}`);
  }
  const problem = validate(CONFIG_SCHEMA, raw, 'config');
  if (problem) throw new Error(`${file} is invalid: ${problem}`);
  // checked against CONFIG_SCHEMA above
  return raw as Partial<Config>;
}

/**
 * Written the way a browser writes its Origin header (no slash, lowercase host, no default port), so the two compare.
 * Only http and https count: anything else would turn into the origin "null", which sandboxed and file pages send.
 */
function webOrigin(entry: string): string {
  const url = URL.parse(entry);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url.origin : entry;
}

export function loadConfig(): Config {
  ensureHome();
  const p = configPath();
  if (!existsSync(p)) {
    const c = defaultConfig();
    saveConfig(c);
    return c;
  }
  const raw = parseConfig(readFileSync(p, 'utf8'), p);
  const base = defaultConfig(raw.port ?? 7777);
  const allowedOrigins = (raw.allowedOrigins ?? base.allowedOrigins).map(webOrigin);
  return { ...base, ...raw, allowedOrigins, profiles: raw.profiles ?? base.profiles };
}

export function saveConfig(c: Config): void {
  ensureHome();
  // written next to the file and renamed: a crash half-way must not leave a config that no longer parses
  const tmp = `${configPath()}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, configPath());
}

/** Where a daemon bound to `bind` is reached from this machine. */
export function localUrl(c: { bind: string; port: number }, scheme: 'http' | 'ws' = 'http'): string {
  const host = c.bind === '0.0.0.0' ? '127.0.0.1' : c.bind === '::' ? '::1' : c.bind;
  return `${scheme}://${host.includes(':') ? `[${host}]` : host}:${c.port}`;
}

/** Absolute, ~-expanded file roots. */
export function resolvedRoots(c: Config): string[] {
  return c.fileRoots.map((r) => resolve(expandHome(r)));
}
