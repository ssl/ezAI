import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  ApiProtocol,
  CodexWireApi,
  KindAvailability,
  LimitWindow,
  McpServerInfo,
  ModelOption,
  Profile,
  ProfileLimits,
  ProfileType,
  ProviderStatus,
  SessionKind,
} from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Module } from '../core/app.ts';
import { ProtoErr } from '../core/app.ts';
import { expandHome, ezaiHome, type ProfileConfig, resolvedRoots, saveConfig, skillsDir } from '../core/config.ts';
import { migrate, row, rows } from '../core/db.ts';
import { type ApiTarget, outputCap, presetOf } from '../lib/api-presets.ts';
import { searchPath } from '../lib/bin-path.ts';
import { kindsOf, type ModelFacts } from '../lib/capabilities.ts';
import { type ControlModels, TtlCache } from '../lib/claude-control.ts';
import { BUNDLED_CATALOG, type CatalogRow, fetchCatalog, mergeModels } from '../lib/claude-models.ts';
import { mapLimit } from '../lib/concurrency.ts';
import { errText } from '../lib/errors.ts';
import { realOr } from '../lib/fs.ts';
import { isRecord } from '../lib/guards.ts';
import { assertModelServer } from '../lib/model-server.ts';
import { Ollama, type OllamaModelFacts } from '../lib/ollama.ts';
import { isWithin } from '../lib/paths.ts';
import { agentCommand, engineOf, PROVIDERS } from '../lib/providers.ts';
import { acpSignedIn } from '../sessions/acp-runtime.ts';
import { resolveClaudeBinary } from '../sessions/claude-runtime.ts';
import { codexAccount, codexModels } from '../sessions/codex-runtime.ts';
import { oneOffDeadline, type TurnSink } from '../sessions/runtime.ts';
import { syncGlobalSkills } from '../sessions/workspace.ts';
import {
  type ApiAccounts,
  apiOption,
  apiSettingsOf,
  apiUpdate,
  createApiAccounts,
  MODELS_SCHEMA,
  registerApiOps,
  URL_MAX,
  WIRE_APIS,
} from './profiles/api.ts';

interface LimitDbRow {
  key: string;
  utilization: number | null;
  resets_at: string | null;
  status: string;
  updated_at: string;
  overage_status: string | null;
  overage_resets_at: string | null;
  is_using_overage: number | null;
}

const run = promisify(execFile);

/** The limit refresh asks for a one-word answer; a Claude Code that takes longer than this is stuck. */
const LIMIT_REFRESH_TIMEOUT_MS = 2 * 60_000;

const ENV_FORBIDDEN = /^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_.*|CLAUDE_CONFIG_DIR|HOME|PATH)$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
export function validateEnv(env: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME.test(k)) throw new ProtoErr('bad_request', `invalid env name ${k}`);
    if (ENV_FORBIDDEN.test(k)) throw new ProtoErr('bad_request', `env key ${k} is not allowed`);
    if (typeof v !== 'string') throw new ProtoErr('bad_request', `env ${k} must be a string`);
    if (Buffer.byteLength(v) > 4096) throw new ProtoErr('bad_request', `env ${k} is larger than 4 KB`);
    out[k] = v;
  }
  return out;
}

export interface ProfilesService {
  get(id: string): ProfileConfig; // throws not_found
  list(): ProfileConfig[];
  /** Never inherits the user's shell env wholesale. `model` lets an api profile point Claude Code's background models at it. */
  envFor(id: string, opts?: { model?: string }): Promise<Record<string, string>>;
  /** Changes whenever the stored token changes, so running Claude Code processes get restarted. */
  credentialVersion(id: string): number;
  /** Computes and creates the dir; it links no skills (syncSkills does). */
  configDirFor(id: string): string;
  /** Links the skills of the accounts that share this account's config dir into it, when they changed since the last sync. */
  syncSkills(id: string): void;
  /** api: the first known model whose `kind` is ok, else ''; ollama code: the first listed model with tools that can run code. */
  defaultModel(id: string, kind?: SessionKind): string;
  /** Unknown models count as the profile's own kinds. */
  availability(id: string, kind: SessionKind, model: string): Promise<KindAvailability>;
  /** The chat endpoint of an api profile, with its key; throws unavailable when a key is needed and none is stored. */
  apiTarget(id: string, model?: string): Promise<ApiTarget>;
  /** The context window an api profile's provider (or its llama.cpp server) reported for `model`; undefined when unknown. */
  contextWindow(id: string, model: string): number | undefined;
  ollama(): Ollama;
  recordLimit(profileId: string, info: unknown): void;
  limits(): ProfileLimits[];
  /** ACP only lists its models per session, so they are remembered here. */
  recordModels(profileId: string, models: ModelOption[]): void;
  /** Survives a restart; empty when no session ran since the last sign-in. */
  offeredModels(profileId: string): ModelOption[];
}

/** Read back entry by entry: what is not a model (a damaged row) is left out. */
function storedModels(json: string, profileType: ProfileType): ModelOption[] {
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: ModelOption[] = [];
  for (const m of list) {
    if (isRecord(m) && typeof m.id === 'string' && typeof m.label === 'string') out.push({ id: m.id, label: m.label, profileType });
  }
  return out;
}

const ollamaFacts = (f: OllamaModelFacts): ModelFacts => ({
  ...(f.capabilities ? { capabilities: f.capabilities, tools: f.capabilities.includes('tools') } : {}),
  ...(f.contextLength !== undefined ? { contextWindow: f.contextLength } : {}),
});

interface ProfileUpdate {
  id: string;
  env?: Record<string, string>;
  additionalDirectories?: string[];
  label?: string;
  color?: number;
  baseUrl?: string;
  codeBaseUrl?: string;
  wireApi?: CodexWireApi;
  codeProtocol?: ApiProtocol | 'none';
  models?: string[];
  images?: boolean | null;
  thinking?: boolean;
  daybreak?: boolean;
}

const BASE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ'];

const ollamaConfigDir = (): string => join(ezaiHome(), 'claude-ollama');

/** What the ops of this module use besides the shared service. */
interface ModelLists {
  api: ApiAccounts;
  /** The installed models with what `show` says about each, or null when it could not tell. */
  ollamaModels(): Promise<Array<{ name: string; facts: ModelFacts | null }>>;
}

function createProfilesService(app: App): ProfilesService & ModelLists {
  const ollama = new Ollama(app.config.ollamaUrl);
  migrate(app.db, [
    {
      name: 'profile_limits_001',
      sql: `
    CREATE TABLE profile_limits (
      profile_id TEXT NOT NULL, key TEXT NOT NULL, utilization REAL, resets_at TEXT, status TEXT NOT NULL, updated_at TEXT NOT NULL,
      overage_status TEXT, overage_resets_at TEXT, is_using_overage INTEGER, PRIMARY KEY (profile_id, key)
    );`,
    },
    {
      name: 'profile_models_001',
      sql: 'CREATE TABLE profile_models (profile_id TEXT PRIMARY KEY, models TEXT NOT NULL);',
    },
  ]);
  const limitsFor = (profileId: string): LimitWindow[] =>
    rows<LimitDbRow>(app.db, 'SELECT * FROM profile_limits WHERE profile_id = ? ORDER BY key', profileId).map((r) => ({
      key: r.key,
      utilization: r.utilization,
      resetsAt: r.resets_at,
      status: r.status,
      updatedAt: r.updated_at,
      ...(r.overage_status ? { overageStatus: r.overage_status } : {}),
      ...(r.overage_resets_at ? { overageResetsAt: r.overage_resets_at } : {}),
      ...(r.is_using_overage != null ? { isUsingOverage: !!r.is_using_overage } : {}),
    }));
  const versions = new Map<string, number>();
  app.bus.on('profile.credentials', (id: string) => {
    versions.set(id, (versions.get(id) ?? 0) + 1);
    // another login may offer other models, and a removed profile must not leave its list behind
    app.db.prepare('DELETE FROM profile_models WHERE profile_id = ?').run(id);
  });
  const api = createApiAccounts(app, {
    get: (id) => svc.get(id),
    credentialVersion: (id) => svc.credentialVersion(id),
    configDirFor: (id) => svc.configDirFor(id),
  });
  // by name|modified_at, so a re-pulled model is asked again
  const showCache = new Map<string, ModelFacts | null>();
  /** The facts last seen per model name, in the order Ollama listed them. */
  let ollamaKnown = new Map<string, ModelFacts | null>();
  const showFacts = async (name: string): Promise<ModelFacts | null> => {
    try {
      return ollamaFacts(await ollama.show(name));
    } catch {
      return null;
    }
  };
  const factsOf = async (p: ProfileConfig, model: string): Promise<ModelFacts | null> => {
    if (!model) return null;
    if (p.type === 'api') return api.cached(p.id)?.models.find((m) => m.id === model) ?? null;
    if (p.type !== 'ollama') return null;
    if (ollamaKnown.has(model)) return ollamaKnown.get(model) ?? null;
    const facts = await showFacts(model);
    if (facts) ollamaKnown.set(model, facts);
    return facts;
  };
  /** Accounts of one kind may share a dir (Ollama, Claude accounts that are not isolated). */
  const dirOf = (p: ProfileConfig): string =>
    p.type === 'ollama'
      ? ollamaConfigDir()
      : p.type === 'chatgpt' || p.type === 'google' || p.type === 'api'
        ? join(ezaiHome(), `${p.type}-${p.id}`)
        : p.isolated
          ? join(ezaiHome(), `claude-${p.id}`)
          : resolve(expandHome(app.config.claudeConfigDir));
  const svc: ProfilesService & ModelLists = {
    api,
    credentialVersion: (id) => versions.get(id) ?? 0,
    list: () => app.config.profiles,
    get(id) {
      const p = app.config.profiles.find((x) => x.id === id);
      if (!p) throw new ProtoErr('not_found', `unknown profile ${id}`);
      return p;
    },
    configDirFor(id) {
      const p = svc.get(id);
      const dir = dirOf(p);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    },
    syncSkills(id) {
      const p = svc.get(id);
      // Claude Code reads CLAUDE_CONFIG_DIR/skills, Codex CODEX_HOME/skills; the Google agent has no skills
      if (engineOf(p) === 'acp') return;
      const dir = svc.configDirFor(id);
      const sharing = app.config.profiles.filter((x) => engineOf(x) !== 'acp' && dirOf(x) === dir).map((x) => x.id);
      if (app.services.skills) app.services.skills.sync(dir, sharing);
      else syncGlobalSkills(skillsDir(), dir, () => sharing.length > 0);
    },
    defaultModel(id, kind = 'code') {
      const p = svc.get(id);
      if (p.type === 'api') {
        const listed = api.cached(id)?.models ?? [];
        const known = new Set(listed.map((m) => m.id));
        const all: Array<[string, ModelFacts | null]> = [
          ...listed.map((m): [string, ModelFacts] => [m.id, m]),
          ...(p.models ?? []).filter((m) => !known.has(m)).map((m): [string, null] => [m, null]),
        ];
        return all.find(([, f]) => kindsOf(p, f)[kind].ok)?.[0] ?? '';
      }
      if (p.type === 'ollama') {
        if (kind === 'code') for (const [name, f] of ollamaKnown) if (f?.tools && kindsOf(p, f).code.ok) return name;
        return 'qwen3-coder-next';
      }
      return p.type === 'claude' ? 'sonnet' : 'default';
    },
    async availability(id, kind, model) {
      const p = svc.get(id);
      return kindsOf(p, await factsOf(p, model))[kind];
    },
    contextWindow(id, model) {
      if (svc.get(id).type !== 'api') return undefined;
      return api.cached(id)?.models.find((m) => m.id === model)?.contextWindow;
    },
    async apiTarget(id, model) {
      const target = await api.target(svc.get(id));
      target.images = (await svc.availability(id, 'chat', model ?? '')).images;
      target.maxTokens = outputCap(api.cached(id)?.models.find((m) => m.id === model)?.maxOutput, target.maxTokens);
      return target;
    },
    async ollamaModels() {
      const local = await ollama.list();
      const out = await mapLimit(local, 4, async (m) => {
        const key = `${m.name}|${m.modifiedAt ?? ''}`;
        if (!showCache.has(key)) {
          const facts = await showFacts(m.name);
          // a failed show is asked again next time
          if (facts) showCache.set(key, facts);
          else return { name: m.name, facts: m.capabilities ? ollamaFacts({ capabilities: m.capabilities }) : null };
        }
        return { name: m.name, facts: showCache.get(key) ?? null };
      });
      ollamaKnown = new Map(out.map((m) => [m.name, m.facts]));
      return out;
    },
    ollama: () => ollama,
    recordModels(profileId, models) {
      if (!app.config.profiles.some((p) => p.id === profileId)) return;
      // stored, not kept in memory: an agent only lists its models inside a session, and the picker needs them after a restart
      app.db
        .prepare(
          'INSERT INTO profile_models (profile_id, models) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET models = excluded.models',
        )
        .run(profileId, JSON.stringify(models.map((m) => ({ id: m.id, label: m.label }))));
    },
    offeredModels(profileId) {
      const profile = app.config.profiles.find((p) => p.id === profileId);
      const stored = row<{ models: string }>(app.db, 'SELECT models FROM profile_models WHERE profile_id = ?', profileId);
      return profile && stored ? storedModels(stored.models, profile.type) : [];
    },
    recordLimit(profileId, info) {
      const wins = windowsFromInfo(info, new Date().toISOString());
      if (!wins.length) return;
      const up =
        app.db.prepare(`INSERT INTO profile_limits (profile_id, key, utilization, resets_at, status, updated_at, overage_status, overage_resets_at, is_using_overage)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(profile_id, key) DO UPDATE SET utilization = excluded.utilization, resets_at = excluded.resets_at,
        status = excluded.status, updated_at = excluded.updated_at, overage_status = excluded.overage_status,
        overage_resets_at = excluded.overage_resets_at, is_using_overage = excluded.is_using_overage`);
      for (const w of wins)
        up.run(
          profileId,
          w.key,
          w.utilization,
          w.resetsAt,
          w.status,
          w.updatedAt,
          w.overageStatus ?? null,
          w.overageResetsAt ?? null,
          w.isUsingOverage == null ? null : w.isUsingOverage ? 1 : 0,
        );
      app.emit('profile.limits', { profileId, windows: limitsFor(profileId) }, 'sessions');
    },
    limits: () =>
      app.config.profiles
        .filter((p) => p.type === 'claude' || p.type === 'chatgpt')
        .map((p) => ({ profileId: p.id, windows: limitsFor(p.id) })),
    async envFor(id, opts = {}) {
      const p = svc.get(id);
      const env = baseEnv();
      if (p.type === 'api') return api.env(p, env, opts.model);
      // ChatGPT and Google: the official client holds its own login; no keys or tokens are passed in
      if (p.type === 'chatgpt') {
        env.CODEX_HOME = svc.configDirFor(id);
        return env;
      }
      if (p.type === 'google') {
        env.EZAI_AGENT_HOME = svc.configDirFor(id);
        return env;
      }
      for (const [k, v] of Object.entries(p.env ?? {})) if (!ENV_FORBIDDEN.test(k)) env[k] = v;
      env.CLAUDE_CONFIG_DIR = svc.configDirFor(id);
      env.CLAUDE_AGENT_SDK_CLIENT_APP = `ezai/${app.version}`;
      if (p.type === 'claude') {
        if (!p.secretRef) throw new ProtoErr('bad_request', `profile ${id} has no secretRef`);
        const token = await app.secrets.get(p.secretRef);
        if (!token) throw new ProtoErr('unavailable', `no token stored for profile ${id} (run: ezai profile add ${id} --type claude)`);
        env.CLAUDE_CODE_OAUTH_TOKEN = token;
      } else {
        await assertModelServer(app.config.ollamaUrl, 'Ollama');
        env.ANTHROPIC_BASE_URL = app.config.ollamaUrl;
        env.ANTHROPIC_AUTH_TOKEN = 'ollama';
        env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
      }
      // explicit: never let an API key take precedence over the subscription token
      env.ANTHROPIC_API_KEY = '';
      return env;
    },
  };
  return svc;
}

/** Never the daemon's environment wholesale. */
export function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of BASE_ENV_KEYS) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  env.HOME ??= homedir();
  // the claude binary is usually in ~/.local/bin
  env.PATH = searchPath(env.PATH);
  return env;
}

const iso = (sec: unknown): string | null => (typeof sec === 'number' && Number.isFinite(sec) ? new Date(sec * 1000).toISOString() : null);

/** Reads info.unifiedWindows ({key: {utilization, resetsAt, status}}), else rateLimitType + utilization. */
export function windowsFromInfo(info: unknown, at: string): LimitWindow[] {
  if (!isRecord(info)) return [];
  const extra = {
    ...(info.overageStatus ? { overageStatus: String(info.overageStatus) } : {}),
    ...(info.overageResetsAt ? { overageResetsAt: iso(info.overageResetsAt) } : {}),
    ...(typeof info.isUsingOverage === 'boolean' ? { isUsingOverage: info.isUsingOverage } : {}),
  };
  const out: LimitWindow[] = [];
  const uw = info.unifiedWindows;
  if (isRecord(uw)) {
    for (const [key, w] of Object.entries(uw)) {
      if (!isRecord(w)) continue;
      out.push({
        key,
        utilization: typeof w.utilization === 'number' ? w.utilization : null,
        resetsAt: iso(w.resetsAt),
        status: String(w.status ?? info.status ?? 'allowed'),
        updatedAt: at,
        ...extra,
      });
    }
  }
  if (!out.length && info.rateLimitType) {
    out.push({
      key: String(info.rateLimitType),
      utilization: typeof info.utilization === 'number' ? info.utilization : null,
      resetsAt: iso(info.resetsAt),
      status: String(info.status ?? 'allowed'),
      updatedAt: at,
      ...extra,
    });
  }
  return out;
}

/** A keychain that cannot be read says nothing about the token, so the account is not shown as signed out. */
async function hasToken(app: App, p: ProfileConfig): Promise<boolean> {
  if (!p.secretRef) return false;
  try {
    return await app.secrets.has(p.secretRef);
  } catch (e) {
    app.log.warn('could not check the stored token', { profile: p.id, error: errText(e) });
    return true;
  }
}

export async function toPublic(app: App, p: ProfileConfig): Promise<Profile> {
  const kinds = kindsOf(p, null);
  return {
    id: p.id,
    label: p.label,
    type: p.type,
    color: p.color,
    isolated: p.isolated,
    ...(p.env ? { env: p.env } : {}),
    ...(p.additionalDirectories ? { additionalDirectories: p.additionalDirectories } : {}),
    images: kinds.chat.images || kinds.code.images,
    kinds,
    ...(p.type === 'api' ? { api: { ...apiSettingsOf(p), keyStored: await hasToken(app, p) } } : {}),
    ...(p.type === 'chatgpt' ? { daybreak: !!p.daybreak } : {}),
    hasSecret:
      p.type === 'ollama'
        ? true
        : p.type === 'claude'
          ? await hasToken(app, p)
          : p.type === 'api'
            ? !presetOf(p.preset ?? 'custom').needsKey || (await hasToken(app, p))
            : !!p.linked,
  };
}

export const profilesModule: Module = {
  name: 'profiles',
  init(app: App) {
    const svc = createProfilesService(app);
    app.services.profiles = svc;
    const id = S.str({ minLength: 1, maxLength: 64 });
    const modelCache = new TtlCache<ControlModels | null>(10 * 60_000);
    // Anthropic's catalog counts for 6 hours; after a failed fetch the last copy (or the bundled one) is used and asked again after 15 minutes
    let catalog: { rows: CatalogRow[]; until: number } | null = null;
    let fetchingCatalog: Promise<void> | null = null;
    const stopCatalog = new AbortController();
    app.onStop(() => stopCatalog.abort());
    const catalogRows = async (refresh: boolean): Promise<CatalogRow[]> => {
      if (refresh || !catalog || Date.now() > catalog.until) {
        fetchingCatalog ??= fetchCatalog(app.engines.claudeCatalog, stopCatalog.signal)
          .then((rows) => {
            catalog = { rows, until: Date.now() + 6 * 3_600_000 };
          })
          .catch((e) => {
            app.log.warn('model catalog not fetched', { error: errText(e) });
            catalog = { rows: catalog?.rows ?? BUNDLED_CATALOG, until: Date.now() + 15 * 60_000 };
          })
          .finally(() => {
            fetchingCatalog = null;
          });
        // a slow catalog does not hold the picker up: what is not back in 6 seconds comes from the last copy this time
        await Promise.race([fetchingCatalog, new Promise((r) => setTimeout(r, 6000).unref())]);
      }
      return catalog?.rows ?? BUNDLED_CATALOG;
    };
    const mcpCache = new TtlCache<McpServerInfo[]>(5 * 60_000);
    const agentModels = new TtlCache<ModelOption[]>(10 * 60_000);
    const claudeProfile = (pid: string) => {
      const p = svc.get(pid);
      if (p.type !== 'claude') throw new ProtoErr('bad_request', `profile ${pid} is not a claude profile`);
      return p;
    };
    function checkDirs(dirs: string[]): string[] {
      const roots = resolvedRoots(app.config).map(realOr);
      return dirs.map((d) => {
        const abs = realOr(resolve(expandHome(d)));
        if (!roots.some((r) => isWithin(r, abs))) throw new ProtoErr('forbidden', `directory ${d} is outside the allowed file roots`);
        return abs;
      });
    }
    const emitProfile = async (pid: string) => {
      const profile = await toPublic(app, svc.get(pid));
      app.emit('profile.updated', { profile }, 'sessions');
      return profile;
    };

    app.bus.on('profile.credentials', (pid: string) => {
      modelCache.delete(pid);
      mcpCache.delete(pid);
      agentModels.delete(pid);
    });

    app.op('profiles.get', { scope: 'sessions', params: S.obj({ id }), handler: ({ id }: { id: string }) => toPublic(app, svc.get(id)) });

    app.op('profiles.update', {
      scope: 'admin',
      params: S.obj({
        id,
        env: { type: 'object', additional: S.str({ maxLength: 4096 }), optional: true },
        additionalDirectories: { type: 'array', items: S.str({ minLength: 1, maxLength: 4096 }), maxItems: 50, optional: true },
        label: S.optStr({ minLength: 1, maxLength: 100 }),
        color: S.optInt({ minimum: 1, maximum: 8 }),
        baseUrl: S.optStr({ minLength: 1, maxLength: URL_MAX }),
        codeBaseUrl: S.optStr({ minLength: 1, maxLength: URL_MAX }),
        wireApi: S.optStr({ enum: WIRE_APIS }),
        codeProtocol: S.optStr({ enum: ['anthropic', 'openai', 'none'] }),
        models: MODELS_SCHEMA,
        images: { anyOf: [S.bool(), { type: 'null' }], optional: true },
        thinking: S.optBool(),
        daybreak: S.optBool(),
      }),
      audit: (p: { id: string }) => `update profile ${p.id}`,
      handler: async (p: ProfileUpdate) => {
        const cur = svc.get(p.id);
        const api = [p.baseUrl, p.codeBaseUrl, p.wireApi, p.codeProtocol, p.models, p.images, p.thinking].some((x) => x !== undefined);
        if (api && cur.type !== 'api')
          throw new ProtoErr('bad_request', 'base URLs, wire API, code engine, models, images and thinking are only for API accounts');
        // everything is checked before anything changes: the endpoint decides where the key goes
        const next = api ? await apiUpdate(app, cur, p) : null;
        // a running code session would come back to an engine that cannot read its conversation
        if (next?.engine && app.services.sessions?.runningOn(p.id))
          throw new ProtoErr('conflict', 'a session is running on this account; stop it before its code engine changes');
        if (p.daybreak !== undefined && cur.type !== 'chatgpt') throw new ProtoErr('bad_request', 'daybreak is only for ChatGPT accounts');
        let env: Record<string, string> | undefined;
        if (p.env !== undefined) {
          if (cur.type !== 'claude') throw new ProtoErr('bad_request', 'env is only for claude profiles');
          env = validateEnv(p.env);
        }
        const dirs = p.additionalDirectories !== undefined ? checkDirs(p.additionalDirectories) : undefined;
        if (next) {
          for (const [k, v] of Object.entries(next.fields) as [keyof typeof next.fields, unknown][]) {
            if (v === undefined) delete cur[k];
            else Object.assign(cur, { [k]: v });
          }
          if (next.models?.length) cur.models = next.models;
          else if (next.models) delete cur.models;
        }
        if (env) {
          if (Object.keys(env).length) cur.env = env;
          else delete cur.env;
        }
        if (dirs) {
          if (dirs.length) cur.additionalDirectories = dirs;
          else delete cur.additionalDirectories;
        }
        if (p.label !== undefined) cur.label = p.label;
        if (p.color !== undefined) cur.color = p.color;
        if (p.daybreak) cur.daybreak = true;
        else if (p.daybreak === false) delete cur.daybreak;
        saveConfig(app.config);
        mcpCache.delete(p.id);
        modelCache.delete(p.id);
        if (next?.changed) app.bus.emit('profile.credentials', p.id);
        if (next?.engine) app.bus.emit('profile.engine', p.id);
        return emitProfile(p.id);
      },
    });

    registerApiOps(app, svc.api);

    app.op('profiles.limits', { scope: 'sessions', handler: () => svc.limits() });

    app.op('profiles.refreshLimits', {
      scope: 'sessions',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `refresh limits of ${p.id}`,
      handler: async ({ id }: { id: string }): Promise<ProfileLimits> => {
        claudeProfile(id);
        const rt = app.engines.claudeCode();
        const prompt = 'Reply with: ok';
        const deadline = oneOffDeadline(LIMIT_REFRESH_TIMEOUT_MS);
        let limitMsg: string | null = null;
        const sink: TurnSink = {
          delta() {},
          message() {},
          tool() {},
          usage() {},
          sdkSession() {},
          models() {},
          approval: async () => ({ allow: false }),
          rateLimit: (info) => svc.recordLimit(id, info),
          limit: (m: string) => {
            limitMsg = m;
          },
        };
        try {
          await rt.run(
            {
              sid: `limits-${id}`,
              kind: 'code',
              profileId: id,
              model: 'haiku',
              cwd: null,
              permissionMode: 'plan',
              prompt,
              sdkSessionId: null,
              configDir: svc.configDirFor(id),
              history: [],
              env: () => svc.envFor(id),
              effort: 'default',
              browser: false,
              additionalDirectories: [],
            },
            sink,
            deadline,
          );
        } catch (e) {
          throw new ProtoErr('unavailable', errText(e));
        }
        if (deadline.aborted) throw new ProtoErr('unavailable', 'Claude Code did not answer in time');
        const res = svc.limits().find((l) => l.profileId === id) ?? { profileId: id, windows: [] };
        if (limitMsg && !res.windows.length) throw new ProtoErr('limit_reached', limitMsg);
        return res;
      },
    });

    app.op('profiles.mcp', {
      scope: 'sessions',
      params: S.obj({ id }),
      handler: async ({ id }: { id: string }): Promise<McpServerInfo[]> => {
        claudeProfile(id);
        try {
          return await mcpCache.get(id, async () =>
            (await app.engines.claudeMcp(() => svc.envFor(id))).map((m) => ({
              name: m.name,
              status: m.status,
              ...(m.error ? { error: m.error } : {}),
              ...(m.serverInfo ? { serverInfo: m.serverInfo } : {}),
              ...(Array.isArray(m.tools) ? { toolCount: m.tools.length } : {}),
            })),
          );
        } catch (e) {
          throw new ProtoErr('unavailable', errText(e));
        }
      },
    });

    app.op('profiles.list', { scope: 'sessions', handler: () => Promise.all(svc.list().map((p) => toPublic(app, p))) });

    app.op('profiles.providers', {
      scope: 'sessions',
      handler: () =>
        Promise.all(
          Object.values(PROVIDERS).map(async (def): Promise<ProviderStatus> => {
            const status = { type: def.type, name: def.name, install: def.install, docs: def.docs, images: def.images };
            try {
              if (def.type === 'api') return { ...status, installed: true, version: null };
              if (def.type === 'ollama') return { ...status, installed: true, version: await svc.ollama().version() };
              const env = baseEnv();
              const cmd =
                def.type === 'claude' ? { command: resolveClaudeBinary(env.PATH) ?? 'claude', args: [] } : agentCommand(def.type, env.PATH);
              if (!cmd) return { ...status, installed: false, version: null };
              const { stdout } = await run(cmd.command, [...cmd.args, '--version'], { env, timeout: 15_000 });
              return { ...status, installed: true, version: stdout.trim().split('\n')[0] ?? null };
            } catch {
              return { ...status, installed: false, version: null };
            }
          }),
        ),
    });

    app.op('profiles.models', {
      scope: 'sessions',
      params: S.obj({ id, refresh: S.optBool() }),
      handler: async ({ id, refresh }: { id: string; refresh?: boolean }): Promise<ModelOption[]> => {
        const p = svc.get(id);
        const kinds = kindsOf(p, null);
        const withKinds = (list: ModelOption[]) => list.map((m) => ({ ...m, kinds }));
        if (p.type === 'api') {
          const { models, error } = await svc.api.models(id, !!refresh);
          const manual = p.models ?? [];
          if (!models && !manual.length) throw new ProtoErr('unavailable', error ?? 'the provider listed no models');
          const listed = (models ?? []).map((m) => apiOption(p, m));
          const known = new Set(listed.map((m) => m.id));
          const added = manual
            .filter((m) => !known.has(m))
            .map((m): ModelOption => ({ id: m, label: m, profileType: 'api', group: 'Added', kinds: kindsOf(p, null) }));
          return [...listed, ...added];
        }
        if (p.type === 'claude') {
          if (refresh) modelCache.delete(id);
          const live = await modelCache.get(id, async () => {
            try {
              return await app.engines.claudeModels(() => svc.envFor(id));
            } catch (e) {
              app.log.warn('supportedModels failed', { profile: id, error: errText(e) });
              return null;
            }
          });
          if (!live) modelCache.delete(id);
          return withKinds(mergeModels(live?.models ?? [], await catalogRows(!!refresh), live?.version));
        }
        if (p.type === 'chatgpt' || p.type === 'google') {
          const auto: ModelOption = { id: 'default', label: 'Default', profileType: p.type };
          if (p.type === 'google') {
            const list = svc.offeredModels(id);
            return withKinds(list.length ? list : [auto]);
          }
          const live = await agentModels.get(id, async () => {
            try {
              return await codexModels(await svc.envFor(id));
            } catch (e) {
              app.log.warn('model/list failed', { profile: id, error: errText(e) });
              return [];
            }
          });
          if (!live.length) agentModels.delete(id);
          return withKinds(live.length ? live : [auto]);
        }
        return (await svc.ollamaModels()).map(
          ({ name, facts }): ModelOption => ({
            id: name,
            label: name,
            profileType: 'ollama',
            local: true,
            ...(facts?.contextWindow !== undefined ? { contextWindow: facts.contextWindow } : {}),
            ...(facts?.tools !== undefined ? { tools: facts.tools } : {}),
            kinds: kindsOf(p, facts),
          }),
        );
      },
    });

    // no inference: token present and claude runnable, or ollama reachable
    app.op('profiles.test', {
      scope: 'sessions',
      params: S.obj({ id }),
      handler: async ({ id }: { id: string }) => {
        const p = svc.get(id);
        try {
          if (p.type === 'ollama') {
            const v = await svc.ollama().version();
            return { ok: true, detail: `ollama ${v}` };
          }
          if (p.type === 'api') {
            const models = await svc.api.fetchModels(id);
            return { ok: true, detail: `${models.length} models at ${new URL(apiSettingsOf(p).baseUrl).host}` };
          }
          const env = await svc.envFor(id);
          if (p.type === 'claude') {
            const { stdout } = await run(resolveClaudeBinary(env.PATH) ?? 'claude', ['--version'], { env, timeout: 15_000 });
            return { ok: true, detail: stdout.trim() };
          }
          let signedIn: boolean, detail: string;
          if (p.type === 'chatgpt') {
            const { account, limits } = await codexAccount(env);
            signedIn = !!account;
            detail = account ? [account.email, account.planType].filter(Boolean).join(', ') : '';
            if (limits) svc.recordLimit(id, limits);
          } else {
            signedIn = await acpSignedIn(env, svc.configDirFor(id));
            detail = PROVIDERS.google.name;
          }
          if (!!p.linked !== signedIn) {
            p.linked = signedIn;
            saveConfig(app.config);
            await emitProfile(id);
          }
          return signedIn ? { ok: true, detail } : { ok: false, error: 'not signed in' };
        } catch (e) {
          return { ok: false, error: errText(e) };
        }
      },
    });
  },
};
