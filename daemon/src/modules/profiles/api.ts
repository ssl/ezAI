// API accounts: their settings, the provider's model list (fetched and cached), the env their engine runs with, and the ops
// that only concern them.
import {
  API_PRESET_IDS,
  type ApiCodeCheck,
  type ApiProbeResult,
  type ApiProtocol,
  type ApiSettings,
  type CodexWireApi,
  type ModelOption,
} from '../../../../protocol/index.ts';
import { S, type Schema } from '../../../../protocol/schema.ts';
import { type App, ProtoErr } from '../../core/app.ts';
import type { ProfileConfig } from '../../core/config.ts';
import { migrate, row } from '../../core/db.ts';
import { checkCode } from '../../lib/api-code-check.ts';
import { type ApiModelInfo, fetchApiModels } from '../../lib/api-models.ts';
import {
  API_PRESETS,
  type ApiInput,
  type ApiTarget,
  hasCodeChoice,
  hasThinkingSwitch,
  normalizeBaseUrl,
  presetOf,
  publicPreset,
  resolveApiSettings,
} from '../../lib/api-presets.ts';
import { kindsOf } from '../../lib/capabilities.ts';
import { CODEX_KEY_ENV, CODEX_RELAY_ENV, codexLabel, writeCodexConfig } from '../../lib/codex-config.ts';
import { errText } from '../../lib/errors.ts';
import { isRecord, num, str } from '../../lib/guards.ts';
import { assertModelServer } from '../../lib/model-server.ts';

const API_MODELS_TTL_MS = 10 * 60_000;
export const URL_MAX = 2048;
export const WIRE_APIS = ['responses', 'chat'] as const satisfies readonly CodexWireApi[];
/** Model ids added by hand to an api profile. */
export const MODELS_SCHEMA: Schema = { type: 'array', items: S.str({ minLength: 1, maxLength: 200 }), maxItems: 200, optional: true };
/** The params that pick a provider and its endpoints (profiles.addApi, profiles.probeApi). */
export const API_FIELDS: Record<string, Schema> = {
  preset: S.str({ enum: API_PRESET_IDS }),
  baseUrl: S.optStr({ minLength: 1, maxLength: URL_MAX }),
  protocol: S.optStr({ enum: ['anthropic', 'openai'] }),
  codeBaseUrl: S.optStr({ minLength: 1, maxLength: URL_MAX }),
  wireApi: S.optStr({ enum: WIRE_APIS }),
  codeProtocol: S.optStr({ enum: ['anthropic', 'openai', 'none'] }),
};
export function cleanModels(models: string[]): string[] {
  return [...new Set(models.map((m) => m.trim()).filter(Boolean))];
}

/** The non-secret settings of an api profile as a client sees them. */
export function apiSettingsOf(p: ProfileConfig): Omit<ApiSettings, 'keyStored'> {
  const def = presetOf(p.preset ?? 'custom');
  return {
    preset: def.id,
    protocol: p.protocol ?? def.protocol,
    baseUrl: p.baseUrl ?? def.baseUrl,
    codeProtocol: p.codeProtocol ?? def.codeProtocol,
    codeBaseUrl: p.codeBaseUrl ?? def.codeBaseUrl,
    ...((p.codeProtocol ?? def.codeProtocol) === 'openai' ? { wireApi: p.wireApi ?? def.wireApi ?? 'responses' } : {}),
    ...(def.local ? { local: true as const } : {}),
    ...(p.code === false ? { code: false as const } : {}),
    models: p.models ?? [],
    ...(p.images !== undefined ? { images: p.images } : {}),
    ...(p.thinking === false ? { thinking: false } : {}),
  };
}

/** The images and thinking a user picks for an api profile; refuses a thinking switch the server would not understand. */
export function apiChoices(
  settings: Pick<ApiSettings, 'preset' | 'protocol'>,
  p: { images?: boolean | null; thinking?: boolean },
): Pick<ProfileConfig, 'images' | 'thinking'> {
  if (p.thinking !== undefined && !hasThinkingSwitch(settings.preset, settings.protocol))
    throw new ProtoErr('bad_request', 'thinking can only be switched off for vLLM, llama.cpp or a custom OpenAI-compatible server');
  return {
    ...(typeof p.images === 'boolean' ? { images: p.images } : {}),
    ...(p.thinking === false ? { thinking: false } : {}),
  };
}

/** Claude Code on a provider other than Anthropic gets the model in its env, so a new model needs a new process. */
export function envNamesModel(p: ProfileConfig): boolean {
  return p.type === 'api' && p.preset !== 'anthropic' && apiSettingsOf(p).codeProtocol === 'anthropic';
}

/** A model from the provider's list, with what each kind can do with it. */
export function apiOption(p: Pick<ProfileConfig, 'preset' | 'codeProtocol' | 'wireApi' | 'images' | 'code'>, m: ApiModelInfo): ModelOption {
  return {
    id: m.id,
    label: m.label,
    profileType: 'api',
    group: 'Provider',
    ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
    ...(m.tools !== undefined ? { tools: m.tools } : {}),
    kinds: kindsOf({ ...p, type: 'api' }, m),
  };
}

/** The api_models row read back entry by entry: what is not a model (a damaged row) is left out. */
function storedApiModels(json: string): ApiModelInfo[] {
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: ApiModelInfo[] = [];
  for (const m of list) {
    const id = isRecord(m) ? str(m.id) : undefined;
    if (!isRecord(m) || !id) continue;
    const contextWindow = num(m.contextWindow);
    const maxOutput = num(m.maxOutput);
    out.push({
      id,
      label: str(m.label) ?? id,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutput !== undefined ? { maxOutput } : {}),
      ...(typeof m.tools === 'boolean' ? { tools: m.tools } : {}),
      ...(typeof m.images === 'boolean' ? { images: m.images } : {}),
    });
  }
  return out;
}

/** What the API part needs of the profiles service. */
interface Profiles {
  get(id: string): ProfileConfig;
  credentialVersion(id: string): number;
  configDirFor(id: string): string;
}

export interface ApiAccounts {
  /** The stored list and whether it is still fresh; null when none was fetched since the last change of key or URL. */
  cached(id: string): { models: ApiModelInfo[]; fresh: boolean } | null;
  /** The chat endpoint without the model's image facts; throws unavailable when a key is needed and none is stored. */
  target(p: ProfileConfig): Promise<ApiTarget>;
  /** Fetches and caches; throws the provider's (redacted) error. */
  fetchModels(id: string): Promise<ApiModelInfo[]>;
  /** The cached list while fresh, else fetched; on failure the stale one (or null) and the error. */
  models(id: string, refresh: boolean): Promise<{ models: ApiModelInfo[] | null; error?: string }>;
  /** Which code engine the account's server can carry, tested with its first model; null when it has no model to test with. */
  checkCode(id: string): Promise<ApiCodeCheck | null>;
  /** Adds what the account's engine (Claude Code or Codex) needs to reach the provider. */
  env(p: ProfileConfig, env: Record<string, string>, model: string | undefined): Promise<Record<string, string>>;
}

export function createApiAccounts(app: App, profiles: Profiles): ApiAccounts {
  migrate(app.db, [
    {
      name: 'api_models_001',
      sql: 'CREATE TABLE api_models (profile_id TEXT PRIMARY KEY, models TEXT NOT NULL, fetched_at TEXT NOT NULL);',
    },
  ]);
  // another key or URL may list other models, and a removed profile must not leave its list behind
  app.bus.on('profile.credentials', (id: string) => {
    app.db.prepare('DELETE FROM api_models WHERE profile_id = ?').run(id);
  });
  const fetching = new Map<string, Promise<ApiModelInfo[]>>();
  const apiKey = async (p: ProfileConfig): Promise<string | null> => (p.secretRef ? await app.secrets.get(p.secretRef) : null);

  const api: ApiAccounts = {
    cached(id) {
      const r = row<{ models: string; fetched_at: string }>(app.db, 'SELECT models, fetched_at FROM api_models WHERE profile_id = ?', id);
      if (!r) return null;
      const age = Date.now() - Date.parse(r.fetched_at);
      return { models: storedApiModels(r.models), fresh: age >= 0 && age < API_MODELS_TTL_MS };
    },
    async target(p) {
      if (p.type !== 'api') throw new ProtoErr('bad_request', `profile ${p.id} is not an API account`);
      const def = presetOf(p.preset ?? 'custom');
      const key = await apiKey(p);
      if (def.needsKey && !key) throw new ProtoErr('unavailable', `no API key stored for profile ${p.id}`);
      const { protocol, baseUrl } = apiSettingsOf(p);
      return {
        protocol,
        baseUrl,
        key,
        auth: protocol === 'openai' ? 'bearer' : def.auth,
        // the preset's defaults: for a turn, apiTarget puts in the model's own and the account's images override
        images: def.images,
        maxTokens: def.maxTokens,
        ...(p.thinking === false && hasThinkingSwitch(def.id, protocol) ? { thinking: false } : {}),
      };
    },
    fetchModels(id) {
      const running = fetching.get(id);
      if (running) return running;
      const version = profiles.credentialVersion(id);
      const run = (async () => {
        const models = await fetchApiModels(await api.target(profiles.get(id)));
        // a key or URL changed meanwhile: this list belongs to the old one
        if (profiles.credentialVersion(id) === version && app.config.profiles.some((p) => p.id === id))
          app.db
            .prepare(
              'INSERT INTO api_models (profile_id, models, fetched_at) VALUES (?, ?, ?) ON CONFLICT(profile_id) DO UPDATE SET models = excluded.models, fetched_at = excluded.fetched_at',
            )
            .run(id, JSON.stringify(models), new Date().toISOString());
        return models;
      })().finally(() => fetching.delete(id));
      fetching.set(id, run);
      return run;
    },
    async models(id, refresh) {
      const cached = api.cached(id);
      if (cached?.fresh && !refresh) return { models: cached.models };
      try {
        return { models: await api.fetchModels(id) };
      } catch (e) {
        const error = errText(e);
        app.log.warn('could not list the models of an API account', { profile: id, error });
        return { models: cached?.models ?? null, error };
      }
    },
    async checkCode(id) {
      const p = profiles.get(id);
      const t = await api.target(p);
      if (!hasCodeChoice(p.preset ?? 'custom', t.protocol))
        throw new ProtoErr('bad_request', 'only a local or custom OpenAI-compatible server has its code engine tested');
      const listed = (await api.models(id, false)).models ?? [];
      const model = listed[0]?.id ?? p.models?.[0];
      if (!model) return null;
      const def = presetOf(p.preset ?? 'custom');
      return checkCode({ baseUrl: t.baseUrl, key: t.key, auth: def.auth, prefer: def.codeProtocol }, model);
    },
    async env(p, env, model) {
      const def = presetOf(p.preset ?? 'custom');
      const key = await apiKey(p);
      if (def.needsKey && !key) throw new ProtoErr('unavailable', `no API key stored for profile ${p.id}`);
      const settings = apiSettingsOf(p);
      await assertModelServer(settings.codeBaseUrl, 'the model server');
      if (settings.codeProtocol === 'openai') {
        const dir = profiles.configDirFor(p.id);
        writeCodexConfig(dir, {
          label: codexLabel(p.label),
          baseUrl: settings.codeBaseUrl,
          wireApi: settings.wireApi ?? 'responses',
          withKey: !!key,
        });
        env.CODEX_HOME = dir;
        if (key) env[CODEX_KEY_ENV] = key;
        // only OpenAI's own API takes Codex's namespace tools (MCP servers, the side browser); other servers get plain functions
        if (p.preset !== 'openai' && (settings.wireApi ?? 'responses') === 'responses') env[CODEX_RELAY_ENV] = settings.codeBaseUrl;
        return env;
      }
      env.CLAUDE_CONFIG_DIR = profiles.configDirFor(p.id);
      env.CLAUDE_AGENT_SDK_CLIENT_APP = `ezai/${app.version}`;
      env.ANTHROPIC_BASE_URL = settings.codeBaseUrl;
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
      if (def.auth === 'x-api-key' && key) env.ANTHROPIC_API_KEY = key;
      else {
        // without a key Claude Code still needs some credential to start
        env.ANTHROPIC_AUTH_TOKEN = key ?? 'ezai';
        env.ANTHROPIC_API_KEY = '';
      }
      // Claude Code's background calls ask for haiku, which other providers do not have
      if (envNamesModel(p) && model)
        for (const k of [
          'ANTHROPIC_DEFAULT_HAIKU_MODEL',
          'ANTHROPIC_DEFAULT_SONNET_MODEL',
          'ANTHROPIC_DEFAULT_OPUS_MODEL',
          'CLAUDE_CODE_SUBAGENT_MODEL',
        ])
          env[k] = model;
      return env;
    },
  };
  return api;
}

export interface ApiUpdate {
  baseUrl?: string;
  codeBaseUrl?: string;
  wireApi?: CodexWireApi;
  codeProtocol?: ApiProtocol | 'none';
  models?: string[];
  /** null: back to what the model list and the preset say. */
  images?: boolean | null;
  thinking?: boolean;
}

/**
 * The api fields an update would set on `cur`, checked; `changed` when where or how the engine connects changes, `engine` when code
 * sessions move to another engine (or to none). A field in `fields` that is undefined is taken off the profile.
 */
export async function apiUpdate(
  app: App,
  cur: ProfileConfig,
  p: ApiUpdate,
): Promise<{
  fields: Pick<ProfileConfig, 'baseUrl' | 'codeProtocol' | 'codeBaseUrl' | 'wireApi' | 'code' | 'images' | 'thinking'>;
  models?: string[];
  changed: boolean;
  engine: boolean;
}> {
  const now = apiSettingsOf(cur);
  const withKey = !!(cur.secretRef && (await app.secrets.has(cur.secretRef)));
  if (p.codeProtocol !== undefined && !hasCodeChoice(now.preset, now.protocol))
    throw new ProtoErr('bad_request', 'the engine of code sessions can only be picked for a local or custom OpenAI-compatible server');
  const picked = p.codeProtocol === 'none' ? undefined : p.codeProtocol;
  const codeProtocol = picked ?? now.codeProtocol;
  const code = p.codeProtocol === undefined ? now.code : p.codeProtocol === 'none' ? false : undefined;
  if (p.wireApi !== undefined && codeProtocol !== 'openai')
    throw new ProtoErr('bad_request', 'the wire API is only for accounts whose code sessions run through Codex');
  const baseUrl = p.baseUrl !== undefined ? normalizeBaseUrl(now.protocol, p.baseUrl, withKey) : now.baseUrl;
  // a picked engine on a server with one address: its other API is found from the OpenAI base URL
  const follows = now.codeBaseUrl === now.baseUrl || normalizeBaseUrl('anthropic', now.baseUrl, false) === now.codeBaseUrl;
  const codeBaseUrl =
    p.codeBaseUrl !== undefined
      ? normalizeBaseUrl(codeProtocol, p.codeBaseUrl, withKey)
      : (p.baseUrl !== undefined || codeProtocol !== now.codeProtocol) && (follows || picked !== undefined)
        ? normalizeBaseUrl(codeProtocol, baseUrl, withKey)
        : now.codeBaseUrl;
  const wireApi = codeProtocol === 'openai' ? (p.wireApi ?? now.wireApi ?? 'responses') : undefined;
  // a field left out keeps its value; undefined in fields takes it away
  const choices = apiChoices(now, p);
  const images = p.images === undefined ? now.images : choices.images;
  const thinking = p.thinking === undefined ? now.thinking : choices.thinking;
  const engine = codeProtocol !== now.codeProtocol || code !== now.code;
  return {
    fields: { baseUrl, codeProtocol, codeBaseUrl, wireApi, code, images, thinking },
    ...(p.models !== undefined ? { models: cleanModels(p.models) } : {}),
    changed: engine || baseUrl !== now.baseUrl || codeBaseUrl !== now.codeBaseUrl || wireApi !== now.wireApi,
    engine,
  };
}

type Resolved = ReturnType<typeof resolveApiSettings>;

/** Where a not yet saved account lists its models. */
function probeTarget(settings: Resolved, key: string | null): ApiTarget {
  const def = presetOf(settings.preset);
  return {
    protocol: settings.protocol,
    baseUrl: settings.baseUrl,
    key,
    auth: settings.protocol === 'openai' ? 'bearer' : def.auth,
    images: def.images,
    maxTokens: def.maxTokens,
  };
}

/** The code engine test of a not yet saved account; undefined where the engine is not tested or the test could not run. */
async function testCode(settings: Resolved, key: string | null, model: string | undefined): Promise<ApiCodeCheck | undefined> {
  const def = presetOf(settings.preset);
  if (!model || !hasCodeChoice(def.id, settings.protocol)) return undefined;
  return checkCode({ baseUrl: settings.baseUrl, key, auth: def.auth, prefer: def.codeProtocol }, model).catch(() => undefined);
}

/**
 * The settings of a new account whose code engine nobody picked: on a server that copies OpenAI's API, the one the test finds.
 * Unchanged when the test cannot run (no model listed, server down): the preset's engine, as before tests.
 */
export async function withTestedCode(input: ApiInput, settings: Resolved, key: string | null): Promise<Resolved> {
  if (input.codeProtocol !== undefined || !hasCodeChoice(settings.preset, settings.protocol)) return settings;
  const models = await fetchApiModels(probeTarget(settings, key)).catch(() => []);
  const code = await testCode(settings, key, models[0]?.id);
  return code ? resolveApiSettings({ ...input, codeProtocol: code.codeProtocol ?? 'none' }, key !== null) : settings;
}

/** profiles.apiPresets, profiles.probeApi and profiles.checkCode. */
export function registerApiOps(app: App, accounts: ApiAccounts): void {
  app.op('profiles.apiPresets', { scope: 'sessions', handler: () => API_PRESETS.map(publicPreset) });

  app.op('profiles.probeApi', {
    scope: 'admin',
    params: S.obj({ ...API_FIELDS, key: S.optStr({ minLength: 1, maxLength: 4096 }) }),
    audit: (p: { preset: string }) => `list models of ${p.preset}`,
    // no stored key here: it would go to whatever URL the caller names
    handler: async (p: ApiInput & { key?: string }): Promise<ApiProbeResult> => {
      const key = p.key ?? null;
      const settings = resolveApiSettings(p, key !== null);
      let models: ApiModelInfo[];
      try {
        models = await fetchApiModels(probeTarget(settings, key));
      } catch (e) {
        return { ok: false, models: [], error: errText(e) };
      }
      const code = await testCode(settings, key, models[0]?.id);
      // what each model can do with the engine the test found, not the one the caller sent
      const tested = code ? resolveApiSettings({ ...p, codeProtocol: code.codeProtocol ?? 'none' }, key !== null) : settings;
      return { ok: true, models: models.map((m) => apiOption(tested, m)), ...(code ? { code } : {}) };
    },
  });

  app.op('profiles.checkCode', {
    scope: 'admin',
    params: S.obj({ id: S.str({ minLength: 1, maxLength: 64 }) }),
    audit: (p: { id: string }) => `test the code engines of ${p.id}`,
    // only tests: the client saves what it shows through profiles.update
    handler: ({ id }: { id: string }): Promise<ApiCodeCheck | null> => accounts.checkCode(id),
  });
}
