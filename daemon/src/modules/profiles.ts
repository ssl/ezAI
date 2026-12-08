import { execFile } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  LimitWindow,
  McpServerInfo,
  ModelOption,
  Profile,
  ProfileLimits,
  ProfileType,
  ProviderStatus,
} from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Module } from '../core/app.ts';
import { ProtoErr } from '../core/app.ts';
import { expandHome, ezaiHome, type ProfileConfig, resolvedRoots, saveConfig, skillsDir } from '../core/config.ts';
import { migrate, row, rows } from '../core/db.ts';
import { searchPath } from '../lib/bin-path.ts';
import { TtlCache } from '../lib/claude-control.ts';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import { Ollama } from '../lib/ollama.ts';
import { isWithin } from '../lib/paths.ts';
import { agentCommand, PROVIDERS } from '../lib/providers.ts';
import { acpSignedIn } from '../sessions/acp-runtime.ts';
import { resolveClaudeBinary } from '../sessions/claude-runtime.ts';
import { codexAccount, codexModels } from '../sessions/codex-runtime.ts';
import { oneOffDeadline, type TurnSink } from '../sessions/runtime.ts';
import { syncGlobalSkills } from '../sessions/workspace.ts';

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

export const CLAUDE_MODELS: ModelOption[] = [
  { id: 'opus', label: 'Opus (latest)', profileType: 'claude' },
  { id: 'sonnet', label: 'Sonnet (latest)', profileType: 'claude' },
  { id: 'haiku', label: 'Haiku (latest)', profileType: 'claude' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2', profileType: 'claude' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', profileType: 'claude' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', profileType: 'claude' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', profileType: 'claude' },
];

const CATALOG_IDS = [
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-opus-4-5',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-5-5',
  'claude-haiku-4-5',
];
/** 'claude-opus-4-8' -> 'Opus 4.8' */
export function catalogLabel(id: string): string {
  const [family = '', ...ver] = id.replace(/^claude-/, '').split('-');
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${ver.join('.')}`;
}
const GROUP_LIVE = 'Claude Code';
const GROUP_ALL = 'All models';
export const MODEL_CATALOG: ModelOption[] = CATALOG_IDS.map((id) => ({
  id,
  label: catalogLabel(id),
  profileType: 'claude',
  group: GROUP_ALL,
}));

/** Catalogue entries already in the live list are kept in the catalogue group too. */
export function mergeModels(live: Array<{ value: string; displayName?: string; description?: string }>): ModelOption[] {
  // no vague "Default" entry: the picker always names the model that actually runs
  const liveOpts: ModelOption[] = live
    .filter((m) => m.value !== 'default')
    .map((m) => ({
      id: m.value,
      label: m.displayName || m.value,
      profileType: 'claude',
      group: GROUP_LIVE,
      ...(m.description ? { description: m.description } : {}),
    }));
  return [...liveOpts, ...MODEL_CATALOG];
}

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
  /** Never inherits the user's shell env wholesale. */
  envFor(id: string): Promise<Record<string, string>>;
  /** Changes whenever the stored token changes, so running Claude Code processes get restarted. */
  credentialVersion(id: string): number;
  configDirFor(id: string): string;
  defaultModel(id: string): string;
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

const BASE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ'];

const ollamaConfigDir = (): string => join(ezaiHome(), 'claude-ollama');

function createProfilesService(app: App): ProfilesService {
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
  const svc: ProfilesService = {
    credentialVersion: (id) => versions.get(id) ?? 0,
    list: () => app.config.profiles,
    get(id) {
      const p = app.config.profiles.find((x) => x.id === id);
      if (!p) throw new ProtoErr('not_found', `unknown profile ${id}`);
      return p;
    },
    configDirFor(id) {
      const p = svc.get(id);
      const dir =
        p.type === 'ollama'
          ? ollamaConfigDir()
          : p.type === 'chatgpt' || p.type === 'google'
            ? join(ezaiHome(), `${p.type}-${p.id}`)
            : p.isolated
              ? join(ezaiHome(), `claude-${p.id}`)
              : resolve(expandHome(app.config.claudeConfigDir));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      syncGlobalSkills(skillsDir(), dir);
      return dir;
    },
    defaultModel(id) {
      const p = svc.get(id);
      return p.type === 'ollama' ? 'qwen3-coder-next' : p.type === 'claude' ? 'sonnet' : 'default';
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
    async envFor(id) {
      const p = svc.get(id);
      const env = baseEnv();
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
  return {
    id: p.id,
    label: p.label,
    type: p.type,
    color: p.color,
    isolated: p.isolated,
    ...(p.env ? { env: p.env } : {}),
    ...(p.additionalDirectories ? { additionalDirectories: p.additionalDirectories } : {}),
    images: PROVIDERS[p.type].images,
    hasSecret: p.type === 'ollama' ? true : p.type === 'claude' ? await hasToken(app, p) : !!p.linked,
  };
}

export const profilesModule: Module = {
  name: 'profiles',
  init(app: App) {
    const svc = createProfilesService(app);
    app.services.profiles = svc;
    const id = S.str({ minLength: 1, maxLength: 64 });
    const modelCache = new TtlCache<Array<{ value: string; displayName?: string; description?: string }> | null>(10 * 60_000);
    const mcpCache = new TtlCache<McpServerInfo[]>(5 * 60_000);
    const agentModels = new TtlCache<ModelOption[]>(10 * 60_000);
    const claudeProfile = (pid: string) => {
      const p = svc.get(pid);
      if (p.type !== 'claude') throw new ProtoErr('bad_request', `profile ${pid} is not a claude profile`);
      return p;
    };
    const real = (q: string) => {
      try {
        return realpathSync(q);
      } catch {
        return q;
      }
    };
    function checkDirs(dirs: string[]): string[] {
      const roots = resolvedRoots(app.config).map(real);
      return dirs.map((d) => {
        const abs = real(resolve(expandHome(d)));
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
        env: S.optAny(),
        additionalDirectories: { type: 'array', items: S.str({ minLength: 1, maxLength: 4096 }), maxItems: 50, optional: true },
        label: S.optStr({ minLength: 1, maxLength: 100 }),
        color: S.optInt({ minimum: 0, maximum: 15 }),
      }),
      audit: (p: { id: string }) => `update profile ${p.id}`,
      handler: async (p: { id: string; env?: unknown; additionalDirectories?: string[]; label?: string; color?: number }) => {
        const cur = svc.get(p.id);
        if (p.env !== undefined) {
          if (cur.type !== 'claude') throw new ProtoErr('bad_request', 'env is only for claude profiles');
          if (!isRecord(p.env) || Array.isArray(p.env)) throw new ProtoErr('bad_request', 'env must be an object');
          const env = validateEnv(p.env);
          if (Object.keys(env).length) cur.env = env;
          else delete cur.env;
        }
        if (p.additionalDirectories !== undefined) {
          const dirs = checkDirs(p.additionalDirectories);
          if (dirs.length) cur.additionalDirectories = dirs;
          else delete cur.additionalDirectories;
        }
        if (p.label !== undefined) cur.label = p.label;
        if (p.color !== undefined) cur.color = p.color;
        saveConfig(app.config);
        mcpCache.delete(p.id);
        modelCache.delete(p.id);
        return emitProfile(p.id);
      },
    });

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
      params: S.obj({ id }),
      handler: async ({ id }: { id: string }) => {
        const p = svc.get(id);
        if (p.type === 'claude') {
          const live = await modelCache.get(id, async () => {
            try {
              return await app.engines.claudeModels(() => svc.envFor(id));
            } catch (e) {
              app.log.warn('supportedModels failed', { profile: id, error: errText(e) });
              return null;
            }
          });
          if (!live) modelCache.delete(id);
          return mergeModels(live ?? CLAUDE_MODELS.slice(0, 3).map((m) => ({ value: m.id, displayName: m.label })));
        }
        if (p.type === 'chatgpt' || p.type === 'google') {
          const auto: ModelOption = { id: 'default', label: 'Default', profileType: p.type };
          if (p.type === 'google') {
            const list = svc.offeredModels(id);
            return list.length ? list : [auto];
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
          return live.length ? live : [auto];
        }
        const local = await svc.ollama().list();
        return local.map((m) => ({ id: m.name, label: m.name, profileType: 'ollama', local: true }) satisfies ModelOption);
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
