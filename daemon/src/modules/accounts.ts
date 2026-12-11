// Tokens go straight into the secret store: they are never returned to a client, logged or written to the audit log.

import type { ApiPresetId, Profile } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Client, Module } from '../core/app.ts';
import { ProtoErr } from '../core/app.ts';
import { type ProfileConfig, saveConfig } from '../core/config.ts';
import { type ApiInput, presetOf, resolveApiSettings } from '../lib/api-presets.ts';
import { errText } from '../lib/errors.ts';
import { isRecord, str } from '../lib/guards.ts';
import type { RpcPeer } from '../lib/jsonrpc.ts';
import { CODE_RE, SetupTokenFlow, TOKEN_RE } from '../lib/setup-token.ts';
import { openAcp } from '../sessions/acp-runtime.ts';
import { openCodex } from '../sessions/codex-runtime.ts';
import { API_FIELDS, apiChoices, apiSettingsOf, cleanModels, MODELS_SCHEMA, withTestedCode } from './profiles/api.ts';
import { baseEnv, toPublic } from './profiles.ts';

const FLOW_TTL_MS = 10 * 60_000;
const MAX_FLOWS = 3;

interface Target {
  id?: string;
  label?: string;
  color?: number;
  isolated?: boolean;
}

export function slugId(label: string, taken: Set<string>): string {
  const base =
    label
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'account';
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** The official client's own sign-in, running until it reports back. */
interface Login {
  owner: Client;
  peer: RpcPeer | null;
  timer: ReturnType<typeof setTimeout>;
}

export const accountsModule: Module = {
  name: 'accounts',
  init(app: App) {
    const flows = new Map<string, { flow: SetupTokenFlow; owner: Client; timer: ReturnType<typeof setTimeout> }>();
    const busy = new Set<SetupTokenFlow>(); // code submitted, waiting for the token
    const drop = (flowId: string) => {
      const f = flows.get(flowId);
      if (!f) return;
      clearTimeout(f.timer);
      flows.delete(flowId);
      f.flow.close();
    };
    const logins = new Map<string, Login>();
    const dropLogin = (id: string) => {
      const l = logins.get(id);
      if (!l) return;
      clearTimeout(l.timer);
      logins.delete(id);
      l.peer?.close();
    };
    app.onStop(() => {
      for (const id of [...flows.keys()]) drop(id);
      for (const f of busy) f.close();
      busy.clear();
      for (const id of [...logins.keys()]) dropLogin(id);
    });
    app.bus.on('client.closed', (c: Client) => {
      for (const [id, f] of [...flows]) if (f.owner === c) drop(id);
      for (const [id, l] of [...logins]) if (l.owner === c) dropLogin(id);
    });

    const owned = (flowId: string, client: Client) => {
      const f = flows.get(flowId);
      if (!f || f.owner !== client) throw new ProtoErr('not_found', 'this login has expired, start again');
      return f;
    };

    /** Checked before anything irreversible happens (a login code can only be used once). */
    function checkTarget(t: Target): void {
      if (t.id !== undefined) {
        if (app.service('profiles').get(t.id).type !== 'claude')
          throw new ProtoErr('bad_request', `profile ${t.id} is not a claude profile`);
      } else if (!t.label?.trim()) throw new ProtoErr('bad_request', 'a name is required');
    }

    async function emitList(): Promise<void> {
      app.emit('profiles.changed', { profiles: await Promise.all(app.config.profiles.map((p) => toPublic(app, p))) }, 'sessions');
    }

    async function store(t: Target, token: string): Promise<Profile> {
      checkTarget(t);
      let profile: ProfileConfig;
      let isNew = false;
      if (t.id !== undefined) profile = app.service('profiles').get(t.id);
      else {
        isNew = true;
        const label = t.label;
        if (label === undefined) throw new ProtoErr('bad_request', 'a name is required');
        const id = slugId(label, new Set(app.config.profiles.map((p) => p.id)));
        const used = new Set(app.config.profiles.map((p) => p.color));
        profile = {
          id,
          label: label.trim(),
          type: 'claude',
          color: t.color ?? [1, 2, 3, 4, 5, 6, 7, 8].find((c) => !used.has(c)) ?? 1,
          secretRef: `keychain:ezai/${id}`,
          ...(t.isolated ? { isolated: true } : {}),
        };
      }
      const ref = profile.secretRef ?? `keychain:ezai/${profile.id}`;
      try {
        await app.secrets.set(ref, token);
      } catch (e) {
        throw new ProtoErr('unavailable', `could not store the token: ${errText(e)}`);
      }
      profile.secretRef = ref;
      if (isNew) app.config.profiles.push(profile);
      saveConfig(app.config);
      app.bus.emit('profile.credentials', profile.id);
      await emitList();
      return toPublic(app, profile);
    }

    const target = {
      id: S.optStr({ minLength: 1, maxLength: 64 }),
      label: S.optStr({ maxLength: 100 }),
      color: S.optInt({ minimum: 1, maximum: 8 }),
      isolated: S.optBool(),
    };
    const describe = (t: Target) => (t.id !== undefined ? `re-link account ${t.id}` : `add account ${t.label?.trim()}`);

    app.op('profiles.linkStart', {
      scope: 'admin',
      audit: () => 'start account login',
      handler: async (_p: unknown, { client }) => {
        for (const [id, f] of [...flows]) if (f.owner === client) drop(id);
        if (flows.size >= MAX_FLOWS) throw new ProtoErr('conflict', 'too many logins in progress');
        let flow: SetupTokenFlow;
        try {
          flow = new SetupTokenFlow(baseEnv());
        } catch (e) {
          throw new ProtoErr('unavailable', `could not start claude setup-token: ${errText(e)}`);
        }
        const flowId = app.newId();
        const timer = setTimeout(() => drop(flowId), FLOW_TTL_MS);
        timer.unref?.();
        flows.set(flowId, { flow, owner: client, timer });
        try {
          return { flowId, url: await flow.url() };
        } catch (e) {
          drop(flowId);
          throw new ProtoErr('unavailable', errText(e));
        }
      },
    });

    app.op('profiles.linkFinish', {
      scope: 'admin',
      params: S.obj({ flowId: S.str({ minLength: 1, maxLength: 64 }), code: S.str({ minLength: 1, maxLength: 2048 }), ...target }),
      audit: describe,
      handler: async (p: Target & { flowId: string; code: string }, { client }) => {
        const f = owned(p.flowId, client);
        checkTarget(p);
        const code = p.code.trim();
        if (!CODE_RE.test(code)) throw new ProtoErr('bad_request', 'that does not look like a login code');
        clearTimeout(f.timer);
        flows.delete(p.flowId);
        busy.add(f.flow);
        try {
          let token: string;
          try {
            token = await f.flow.submit(code);
          } catch (e) {
            throw new ProtoErr('unavailable', errText(e));
          }
          return await store(p, token);
        } finally {
          busy.delete(f.flow);
          f.flow.close();
        }
      },
    });

    app.op('profiles.linkCancel', {
      scope: 'admin',
      params: S.obj({ flowId: S.str({ minLength: 1, maxLength: 64 }) }),
      handler: ({ flowId }: { flowId: string }, { client }) => {
        if (flows.get(flowId)?.owner === client) drop(flowId);
        return {};
      },
    });

    // fallback: a token the user made with `claude setup-token`
    app.op('profiles.setToken', {
      scope: 'admin',
      params: S.obj({ token: S.str({ minLength: 1, maxLength: 4096 }), ...target }),
      audit: describe,
      handler: (p: Target & { token: string }) => {
        const token = p.token.replace(/\s+/g, ''); // terminals wrap long tokens
        if (TOKEN_RE.exec(token)?.[0] !== token) throw new ProtoErr('bad_request', 'that is not a setup token (it starts with sk-ant-oat)');
        return store(p, token);
      },
    });

    const nextColor = () => {
      const used = new Set(app.config.profiles.map((p) => p.color));
      return [1, 2, 3, 4, 5, 6, 7, 8].find((c) => !used.has(c)) ?? 1;
    };

    app.op('profiles.add', {
      scope: 'admin',
      params: S.obj({
        type: S.str({ enum: ['chatgpt', 'google', 'ollama'] }),
        label: S.str({ minLength: 1, maxLength: 100 }),
        color: S.optInt({ minimum: 1, maximum: 8 }),
      }),
      audit: (p: { type: string; label: string }) => `add ${p.type} account ${p.label.trim()}`,
      handler: async (p: { type: 'chatgpt' | 'google' | 'ollama'; label: string; color?: number }) => {
        if (!p.label.trim()) throw new ProtoErr('bad_request', 'a name is required');
        // the Antigravity CLI keeps one login per computer user
        if (p.type === 'google' && app.config.profiles.some((x) => x.type === 'google'))
          throw new ProtoErr('conflict', 'the Google client holds one login; remove the existing Google account first');
        const profile: ProfileConfig = {
          id: slugId(p.label, new Set(app.config.profiles.map((x) => x.id))),
          label: p.label.trim(),
          type: p.type,
          color: p.color ?? nextColor(),
        };
        app.config.profiles.push(profile);
        saveConfig(app.config);
        await emitList();
        return toPublic(app, profile);
      },
    });

    async function storeKey(ref: string, key: string): Promise<void> {
      try {
        await app.secrets.set(ref, key);
      } catch (e) {
        throw new ProtoErr('unavailable', `could not store the API key: ${errText(e)}`);
      }
    }

    app.op('profiles.addApi', {
      scope: 'admin',
      params: S.obj({
        ...API_FIELDS,
        label: S.str({ minLength: 1, maxLength: 100 }),
        color: S.optInt({ minimum: 1, maximum: 8 }),
        key: S.optStr({ minLength: 1, maxLength: 4096 }),
        models: MODELS_SCHEMA,
        images: S.optBool(),
        thinking: S.optBool(),
      }),
      audit: (p: { preset: ApiPresetId; label: string }) => `add api account ${p.label.trim()} (${p.preset})`,
      handler: async (
        p: ApiInput & { label: string; color?: number; key?: string; models?: string[]; images?: boolean; thinking?: boolean },
      ) => {
        if (!p.label.trim()) throw new ProtoErr('bad_request', 'a name is required');
        const key = p.key?.trim() || null;
        if (presetOf(p.preset).needsKey && !key) throw new ProtoErr('bad_request', 'an API key is required');
        const given = resolveApiSettings(p, key !== null);
        const choices = apiChoices(given, p);
        const settings = await withTestedCode(p, given, key);
        const id = slugId(p.label, new Set(app.config.profiles.map((x) => x.id)));
        const models = cleanModels(p.models ?? []);
        const profile: ProfileConfig = {
          id,
          label: p.label.trim(),
          type: 'api',
          color: p.color ?? nextColor(),
          secretRef: `keychain:ezai/${id}`,
          ...settings,
          ...(models.length ? { models } : {}),
          ...choices,
        };
        if (key) await storeKey(`keychain:ezai/${id}`, key);
        app.config.profiles.push(profile);
        saveConfig(app.config);
        await emitList();
        return toPublic(app, profile);
      },
    });

    app.op('profiles.setApiKey', {
      scope: 'admin',
      params: S.obj({
        id: S.str({ minLength: 1, maxLength: 64 }),
        key: { anyOf: [S.str({ minLength: 1, maxLength: 4096 }), { type: 'null' }] },
      }),
      audit: (p: { id: string; key: string | null }) => `${p.key === null ? 'remove' : 'replace'} api key of ${p.id}`,
      handler: async (p: { id: string; key: string | null }) => {
        const profile: ProfileConfig = app.service('profiles').get(p.id);
        if (profile.type !== 'api') throw new ProtoErr('bad_request', `profile ${p.id} is not an API account`);
        const ref = profile.secretRef ?? `keychain:ezai/${profile.id}`;
        const key = p.key?.trim() || null;
        const api = apiSettingsOf(profile);
        if (key === null) {
          if (presetOf(api.preset).needsKey) throw new ProtoErr('bad_request', 'this provider needs an API key; replace it instead');
          await app.secrets.delete(ref);
        } else {
          // the same rule as at creation: a key never goes over plain http to another computer
          const { codeProtocol: _engine, ...where } = api;
          resolveApiSettings(where, true);
          await storeKey(ref, key);
        }
        if (profile.secretRef !== ref) {
          profile.secretRef = ref;
          saveConfig(app.config);
        }
        app.bus.emit('profile.credentials', profile.id);
        const pub = await toPublic(app, profile);
        app.emit('profile.updated', { profile: pub }, 'sessions');
        return pub;
      },
    });

    /** Called from timers and the client's own events, where nobody awaits it: it never rejects. */
    async function finishLogin(id: string, login: Login, error: string | null): Promise<void> {
      if (logins.get(id) !== login) return;
      dropLogin(id);
      const profile = app.config.profiles.find((x) => x.id === id);
      if (!profile) return;
      let failure = error;
      if (!failure) {
        const was = profile.linked;
        profile.linked = true;
        try {
          saveConfig(app.config);
        } catch (e) {
          // not saved is not signed in: the client hears why instead of waiting for an answer that never comes
          profile.linked = was;
          failure = `could not save the sign-in: ${errText(e)}`;
        }
      }
      try {
        if (!failure) {
          app.bus.emit('profile.credentials', id);
          await emitList();
        }
      } catch (e) {
        app.log.warn('could not announce a sign-in', { profile: id, error: errText(e) });
      }
      try {
        app.emitTo(login.owner, 'profiles.login', { id, ok: !failure, ...(failure ? { error: failure } : {}) });
      } catch (e) {
        app.log.warn('could not report the end of a sign-in', { profile: id, error: errText(e) });
      }
    }

    app.op('profiles.login', {
      scope: 'admin',
      params: S.obj({ id: S.str({ minLength: 1, maxLength: 64 }) }),
      audit: (p: { id: string }) => `sign in account ${p.id}`,
      handler: async ({ id }: { id: string }, { client }) => {
        const profile: ProfileConfig = app.service('profiles').get(id);
        if (profile.type !== 'chatgpt' && profile.type !== 'google')
          throw new ProtoErr('bad_request', `profile ${id} has no client sign-in`);
        dropLogin(id);
        const login: Login = {
          owner: client,
          peer: null,
          timer: setTimeout(() => void finishLogin(id, login, 'the sign-in took too long'), FLOW_TTL_MS),
        };
        login.timer.unref?.();
        logins.set(id, login);
        const exit = (e: Error) => void finishLogin(id, login, e.message);
        try {
          const env = await app.service('profiles').envFor(id);
          if (profile.type === 'chatgpt') {
            login.peer = await openCodex(env, {
              notification: (method, params) => {
                if (method !== 'account/login/completed') return;
                const done = isRecord(params) ? params : {};
                const failure = typeof done.error === 'string' && done.error ? done.error : 'sign-in failed';
                void finishLogin(id, login, done.success === true ? null : failure);
              },
              exit,
            });
            const started = await login.peer.request('account/login/start', { type: 'chatgpt' });
            const url = isRecord(started) ? str(started.authUrl) : undefined;
            if (!url?.startsWith('https://')) throw new Error('Codex returned no sign-in link');
            return { url };
          }
          const { peer, init } = await openAcp(env, { exit }, app.service('profiles').configDirFor(id));
          login.peer = peer;
          // prefer the personal Google sign-in over business, API-key and platform methods
          const methods = init.authMethods.filter((m) => m.type !== 'terminal');
          const method = methods.find((m) => m.id === 'oauth-personal') ?? methods.find((m) => /oauth/i.test(m.id)) ?? methods[0];
          if (!method) throw new Error('sign in by running `agy` once in the terminal, then test the account');
          peer.request('authenticate', { methodId: method.id }, 0).then(
            () => finishLogin(id, login, null),
            (e: Error) => finishLogin(id, login, e.message),
          );
          return {};
        } catch (e) {
          dropLogin(id);
          throw e instanceof ProtoErr ? e : new ProtoErr('unavailable', errText(e));
        }
      },
    });

    app.op('profiles.loginCancel', {
      scope: 'admin',
      params: S.obj({ id: S.str({ minLength: 1, maxLength: 64 }) }),
      handler: ({ id }: { id: string }, { client }) => {
        if (logins.get(id)?.owner === client) dropLogin(id);
        return {};
      },
    });

    /** Best effort: let the client forget its own login. */
    async function signOut(p: ProfileConfig): Promise<void> {
      if (!p.linked) return;
      try {
        const env = await app.service('profiles').envFor(p.id);
        if (p.type === 'chatgpt') {
          const peer = await openCodex(env, {});
          try {
            await peer.request('account/logout');
          } finally {
            peer.close();
          }
        } else if (p.type === 'google') {
          const { peer, init } = await openAcp(env, {}, app.service('profiles').configDirFor(p.id));
          try {
            if (init.can.logout) await peer.request('logout');
          } finally {
            peer.close();
          }
        }
      } catch (e) {
        app.log.warn('sign out failed', { profile: p.id, error: errText(e) });
      }
    }

    app.op('profiles.remove', {
      scope: 'admin',
      params: S.obj({ id: S.str({ minLength: 1, maxLength: 64 }) }),
      audit: (p: { id: string }) => `remove account ${p.id}`,
      handler: async ({ id }: { id: string }) => {
        const p: ProfileConfig = app.service('profiles').get(id);
        if (app.services.sessions?.runningOn(id)) throw new ProtoErr('conflict', 'a session is running on this account; stop it first');
        if (app.services.routines?.enabledOn(id))
          throw new ProtoErr('conflict', 'an enabled routine uses this account; disable or change it first');
        dropLogin(id);
        await signOut(p);
        if (p.secretRef) await app.secrets.delete(p.secretRef);
        app.config.profiles = app.config.profiles.filter((x) => x.id !== id);
        saveConfig(app.config);
        app.db.prepare('DELETE FROM profile_limits WHERE profile_id = ?').run(id);
        app.bus.emit('profile.credentials', id);
        app.bus.emit('profile.removed', id);
        await emitList();
        return {};
      },
    });
  },
};
