import { createHash } from 'node:crypto';
import type { McpServer, McpTestResult, McpTransport, MemoryScope } from '../../../protocol/index.ts';
import { S, type Schema } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { migrate, row, rows } from '../core/db.ts';
import { errText } from '../lib/errors.ts';
import { type McpLaunch, testMcpServer } from '../lib/mcp-client.ts';

export interface McpService {
  /** Part of a warm process's key: changes with every change to a server this account gets, secrets included. Null when it gets none. */
  keyFor(profileId: string): string | null;
  /** The enabled servers of this account with the values of their secrets, read from the secret store. */
  launchFor(profileId: string): Promise<McpLaunch[]>;
}

export const MCP_LIMITS = { servers: 50, name: 64, command: 1000, args: 100, arg: 4000, vars: 50, value: 8192, url: 2000 } as const;
/** The in-process server of the side browser has this name in every code session. */
export const RESERVED_MCP_NAMES = ['browser'];
const TEST_TIMEOUT_MS = 20_000;

const NAME = /^[A-Za-z0-9_-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
const CONTROL = /[\u0000-\u001f\u007f]/;

interface Row {
  id: string;
  name: string;
  transport: string;
  command: string | null;
  args: string;
  url: string | null;
  env_names: string;
  header_names: string;
  enabled: number;
  scope: string;
  created_at: string;
  updated_at: string;
}

/** The values of a server's env and headers, one entry in the secret store per server. */
interface Values {
  env: Record<string, string>;
  headers: Record<string, string>;
}

const strings = (json: string): string[] => {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
};
function parseScope(json: string): MemoryScope {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : 'all';
}
const transportOf = (t: string): McpTransport => (t === 'http' || t === 'sse' ? t : 'stdio');

const toServer = (r: Row): McpServer => {
  const transport = transportOf(r.transport);
  return {
    id: r.id,
    name: r.name,
    transport,
    ...(transport === 'stdio'
      ? { command: r.command ?? '', args: strings(r.args), env: strings(r.env_names) }
      : { url: r.url ?? '', headers: strings(r.header_names) }),
    enabled: !!r.enabled,
    scope: parseScope(r.scope),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
};

export const mcpAppliesTo = (s: McpServer, profileId: string): boolean => s.enabled && (s.scope === 'all' || s.scope.includes(profileId));

/** A secret's value as given: a string sets it, null keeps the one that is stored under that name. */
type SecretInput = Record<string, string | null>;
interface Fields {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: SecretInput;
  url?: string;
  headers?: SecretInput;
  enabled?: boolean;
  scope?: MemoryScope;
}

// The secret store's keychain only takes a value without spaces or quotes: the JSON goes in as base64.
const encode = (v: Values): string => Buffer.from(JSON.stringify(v)).toString('base64');
function decode(text: string): Values {
  const v: unknown = JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
  const map = (x: unknown): Record<string, string> =>
    typeof x === 'object' && x !== null
      ? Object.fromEntries(Object.entries(x).filter((e): e is [string, string] => typeof e[1] === 'string'))
      : {};
  return typeof v === 'object' && v !== null
    ? { env: map(Reflect.get(v, 'env')), headers: map(Reflect.get(v, 'headers')) }
    : { env: {}, headers: {} };
}

export const mcpModule: Module = {
  name: 'mcp',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'mcp_001',
        sql: `CREATE TABLE mcp_servers (
          id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, transport TEXT NOT NULL, command TEXT, args TEXT NOT NULL DEFAULT '[]',
          url TEXT, env_names TEXT NOT NULL DEFAULT '[]', header_names TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1,
          scope TEXT NOT NULL DEFAULT '"all"', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      },
    ]);
    const all = () => rows<Row>(app.db, 'SELECT * FROM mcp_servers ORDER BY name COLLATE NOCASE, created_at').map(toServer);
    const must = (id: string): Row => {
      const r = row<Row>(app.db, 'SELECT * FROM mcp_servers WHERE id = ?', id);
      if (!r) throw new ProtoErr('not_found', `unknown MCP server ${id}`);
      return r;
    };
    const changed = () => app.emit('mcp.updated', { servers: all() }, 'sessions');
    const refOf = (id: string) => `keychain:ezai-mcp/${id}`;

    async function readValues(s: McpServer): Promise<Values> {
      if (!(s.env?.length || s.headers?.length)) return { env: {}, headers: {} };
      let text: string | null;
      try {
        text = await app.secrets.get(refOf(s.id));
      } catch (e) {
        throw new ProtoErr('unavailable', `could not read the stored values of MCP server ${s.name}: ${errText(e)}`);
      }
      if (text === null) throw new ProtoErr('unavailable', `the stored values of MCP server ${s.name} are gone: enter them again`);
      return decode(text);
    }
    async function writeValues(id: string, v: Values): Promise<void> {
      try {
        if (Object.keys(v.env).length || Object.keys(v.headers).length) await app.secrets.set(refOf(id), encode(v));
        else await app.secrets.delete(refOf(id));
      } catch (e) {
        throw new ProtoErr('unavailable', `could not store the values: ${errText(e)}`);
      }
    }

    const launch = (s: McpServer, v: Values): McpLaunch =>
      s.transport === 'stdio'
        ? {
            name: s.name,
            transport: 'stdio',
            command: s.command ?? '',
            args: s.args ?? [],
            env: Object.fromEntries((s.env ?? []).flatMap((k) => (k in v.env ? [[k, v.env[k] ?? '']] : []))),
          }
        : {
            name: s.name,
            transport: s.transport,
            url: s.url ?? '',
            headers: Object.fromEntries((s.headers ?? []).flatMap((k) => (k in v.headers ? [[k, v.headers[k] ?? '']] : []))),
          };

    const setScope = app.db.prepare('UPDATE mcp_servers SET scope = ? WHERE id = ?');
    /** Takes an account out of every list; 'all' stays 'all'. */
    const forget = (keep: (profileId: string) => boolean): boolean => {
      let any = false;
      for (const s of all()) {
        if (s.scope === 'all' || s.scope.every(keep)) continue;
        setScope.run(JSON.stringify(s.scope.filter(keep)), s.id);
        any = true;
      }
      return any;
    };
    const known = () => new Set(app.config.profiles.map((p) => p.id));
    const present = known();
    forget((id) => present.has(id));
    app.bus.on('profile.removed', (id: string) => {
      if (forget((x) => x !== id)) changed();
    });

    const checkScope = (scope: MemoryScope | undefined): string | undefined => {
      if (scope === undefined) return undefined;
      if (scope === 'all') return JSON.stringify('all');
      const ids = [...new Set(scope)];
      if (!ids.length) throw new ProtoErr('bad_request', 'scope: pick at least one account, or all');
      const have = known();
      const unknown = ids.find((id) => !have.has(id));
      if (unknown) throw new ProtoErr('not_found', `unknown profile ${unknown}`);
      return JSON.stringify(ids);
    };
    const checkName = (name: string, without?: string) => {
      if (!NAME.test(name)) throw new ProtoErr('bad_request', 'name: letters, digits, - and _ only');
      if (RESERVED_MCP_NAMES.includes(name.toLowerCase())) throw new ProtoErr('bad_request', `name: ${name} is used by ezAI itself`);
      const taken = row<{ id: string }>(app.db, 'SELECT id FROM mcp_servers WHERE lower(name) = lower(?)', name);
      if (taken && taken.id !== without) throw new ProtoErr('conflict', `there is already an MCP server called ${name}`);
    };
    const checkText = (what: string, v: string) => {
      if (CONTROL.test(v) || !v.isWellFormed()) throw new ProtoErr('bad_request', `${what}: holds a control character`);
    };
    /** The new values for the names given: a null keeps what is stored, a name left out is removed. */
    const mergeSecrets = (what: string, given: SecretInput, stored: Record<string, string>, valid: RegExp) => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(given)) {
        if (!valid.test(k)) throw new ProtoErr('bad_request', `${what}: invalid name ${k}`);
        if (v === null) {
          if (!(k in stored)) throw new ProtoErr('bad_request', `${what}: ${k} has no stored value`);
          out[k] = stored[k] ?? '';
        } else {
          checkText(`${what} ${k}`, v);
          out[k] = v;
        }
      }
      return out;
    };

    interface Built {
      transport: McpTransport;
      command: string | null;
      args: string[];
      url: string | null;
      values: Values;
    }
    function build(p: Partial<Fields>, cur: McpServer | null, stored: Values): Built {
      const transport = p.transport ?? cur?.transport ?? 'stdio';
      const same = cur?.transport === transport;
      if (transport === 'stdio') {
        const command = (p.command ?? (same ? cur?.command : undefined) ?? '').trim();
        if (!command) throw new ProtoErr('bad_request', 'command: empty');
        checkText('command', command);
        const args = p.args ?? (same ? cur?.args : undefined) ?? [];
        for (const a of args) checkText('args', a);
        const env = p.env ? mergeSecrets('env', p.env, stored.env, ENV_NAME) : same ? stored.env : {};
        return { transport, command, args, url: null, values: { env, headers: {} } };
      }
      const url = (p.url ?? (same ? cur?.url : undefined) ?? '').trim();
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new ProtoErr('bad_request', 'url: not a URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ProtoErr('bad_request', 'url: http or https only');
      const headers = p.headers ? mergeSecrets('headers', p.headers, stored.headers, HEADER_NAME) : same ? stored.headers : {};
      return { transport, command: null, args: [], url, values: { env: {}, headers } };
    }

    app.services.mcp = {
      keyFor(profileId) {
        const mine = all().filter((s) => mcpAppliesTo(s, profileId));
        if (!mine.length) return null;
        // updatedAt moves with every change, also of a secret, so no value has to go into the key
        return createHash('sha256')
          .update(JSON.stringify(mine.map((s) => [s.id, s.updatedAt])))
          .digest('hex')
          .slice(0, 16);
      },
      async launchFor(profileId) {
        const mine = all().filter((s) => mcpAppliesTo(s, profileId));
        return Promise.all(mine.map(async (s) => launch(s, await readValues(s))));
      },
    };

    const secretMap: Schema = {
      type: 'object',
      additional: { anyOf: [S.str({ maxLength: MCP_LIMITS.value }), { type: 'null' }] },
      optional: true,
    };
    const fields = {
      name: S.str({ minLength: 1, maxLength: MCP_LIMITS.name }),
      transport: S.str({ enum: ['stdio', 'http', 'sse'] }),
      command: S.optStr({ maxLength: MCP_LIMITS.command }),
      args: { type: 'array', items: S.str({ maxLength: MCP_LIMITS.arg }), maxItems: MCP_LIMITS.args, optional: true } satisfies Schema,
      env: secretMap,
      url: S.optStr({ maxLength: MCP_LIMITS.url }),
      headers: secretMap,
      enabled: S.optBool(),
      scope: {
        anyOf: [S.str({ enum: ['all'] }), { type: 'array', items: S.str({ minLength: 1, maxLength: 64 }), maxItems: 200 }],
        optional: true,
      } satisfies Schema,
    };
    const id = S.str({ minLength: 1, maxLength: 64 });
    const tooMany = (p: Partial<Fields>) => {
      if (Object.keys(p.env ?? {}).length > MCP_LIMITS.vars || Object.keys(p.headers ?? {}).length > MCP_LIMITS.vars)
        throw new ProtoErr('bad_request', `at most ${MCP_LIMITS.vars} variables or headers`);
    };
    const save = app.db.prepare(
      `UPDATE mcp_servers SET name = ?, transport = ?, command = ?, args = ?, url = ?, env_names = ?, header_names = ?, enabled = ?,
       scope = ?, updated_at = ? WHERE id = ?`,
    );

    app.op('mcp.list', { scope: 'sessions', handler: () => all() });

    // a server is a program ezAI starts or a URL it sends secrets to: only an admin client sets one up
    app.op('mcp.create', {
      scope: 'admin',
      params: S.obj(fields),
      audit: (p: Fields) => `create MCP server ${p.name}`,
      handler: async (p: Fields) => {
        if (all().length >= MCP_LIMITS.servers) throw new ProtoErr('bad_request', `at most ${MCP_LIMITS.servers} MCP servers`);
        tooMany(p);
        checkName(p.name);
        const b = build(p, null, { env: {}, headers: {} });
        const scope = checkScope(p.scope) ?? JSON.stringify('all');
        const sid = app.newId();
        await writeValues(sid, b.values);
        const t = new Date().toISOString();
        app.db
          .prepare(
            `INSERT INTO mcp_servers (id, name, transport, command, args, url, env_names, header_names, enabled, scope, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            sid,
            p.name,
            b.transport,
            b.command,
            JSON.stringify(b.args),
            b.url,
            JSON.stringify(Object.keys(b.values.env)),
            JSON.stringify(Object.keys(b.values.headers)),
            p.enabled === false ? 0 : 1,
            scope,
            t,
            t,
          );
        changed();
        return toServer(must(sid));
      },
    });

    app.op('mcp.update', {
      scope: 'admin',
      params: S.obj({ id, ...S.partial(fields) }),
      audit: (p: { id: string }) => `update MCP server ${p.id}`,
      handler: async (p: { id: string } & Partial<Fields>) => {
        const cur = toServer(must(p.id));
        tooMany(p);
        const name = p.name ?? cur.name;
        checkName(name, cur.id);
        const touchesSecrets = p.env !== undefined || p.headers !== undefined || (p.transport && p.transport !== cur.transport);
        const stored = touchesSecrets ? await readValues(cur) : { env: {}, headers: {} };
        const b = build(p, cur, stored);
        const scope = checkScope(p.scope) ?? JSON.stringify(cur.scope);
        if (touchesSecrets) await writeValues(cur.id, b.values);
        const envNames = touchesSecrets ? Object.keys(b.values.env) : b.transport === 'stdio' ? (cur.env ?? []) : [];
        const headerNames = touchesSecrets ? Object.keys(b.values.headers) : b.transport === 'stdio' ? [] : (cur.headers ?? []);
        save.run(
          name,
          b.transport,
          b.command,
          JSON.stringify(b.args),
          b.url,
          JSON.stringify(envNames),
          JSON.stringify(headerNames),
          (p.enabled ?? cur.enabled) ? 1 : 0,
          scope,
          new Date().toISOString(),
          cur.id,
        );
        changed();
        return toServer(must(cur.id));
      },
    });

    app.op('mcp.delete', {
      scope: 'admin',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `delete MCP server ${p.id}`,
      handler: async ({ id }: { id: string }) => {
        must(id);
        app.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
        await app.secrets.delete(refOf(id)).catch(() => {});
        changed();
        return {};
      },
    });

    app.op('mcp.test', {
      scope: 'admin',
      params: S.obj({ id }),
      handler: async ({ id }: { id: string }): Promise<McpTestResult> => {
        const s = toServer(must(id));
        let values: Values;
        try {
          values = await readValues(s);
        } catch (e) {
          return { ok: false, error: errText(e), tools: [] };
        }
        return testMcpServer(launch(s, values), TEST_TIMEOUT_MS);
      },
    });
  },
};
