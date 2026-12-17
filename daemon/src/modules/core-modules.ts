import type { AuditEntry, Settings } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { migrate, row, rows } from '../core/db.ts';
import { isRecord } from '../lib/guards.ts';

/** Key/value store for UI state; values are JSON. */
export const storeModule: Module = {
  name: 'store',
  init(app: App) {
    migrate(app.db, [{ name: 'store_001', sql: 'CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)' }]);
    const key = S.str({ minLength: 1, maxLength: 200 });
    app.op('store.get', {
      scope: 'sessions',
      params: S.obj({ key }),
      handler: ({ key }: { key: string }) => {
        const found = row<{ value: string }>(app.db, 'SELECT value FROM kv WHERE key = ?', key);
        return { value: found ? JSON.parse(found.value) : null };
      },
    });
    app.op('store.set', {
      scope: 'sessions',
      params: S.obj({ key, value: S.any() }),
      handler: ({ key, value }: { key: string; value: unknown }) => {
        const json = JSON.stringify(value);
        if (json.length > 1_000_000) throw new ProtoErr('bad_request', 'value too large');
        app.db
          .prepare(
            'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
          )
          .run(key, json, new Date().toISOString());
        return {};
      },
    });
    app.op('store.delete', {
      scope: 'sessions',
      params: S.obj({ key }),
      handler: ({ key }: { key: string }) => {
        app.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
        return {};
      },
    });
    app.op('store.list', {
      scope: 'sessions',
      params: S.obj({ prefix: S.optStr({ maxLength: 200 }) }),
      handler: ({ prefix }: { prefix?: string }) =>
        // the prefix is literal text: its own %, _ and \ are escaped, which only works with an ESCAPE clause
        rows<{ key: string }>(
          app.db,
          "SELECT key FROM kv WHERE key LIKE ? ESCAPE '\\' ORDER BY key",
          `${(prefix ?? '').replace(/[\\%_]/g, '\\$&')}%`,
        ).map((r) => r.key),
    });
  },
};

export function getSettings(app: App): Settings {
  const found = row<{ value: string }>(app.db, "SELECT value FROM kv WHERE key = 'settings'");
  const s: Settings = { ...DEFAULT_SETTINGS };
  // the row is in the store every client can write to: only what is a setting, with a value it can have, is taken over
  const stored: unknown = found ? JSON.parse(found.value) : null;
  if (!isRecord(stored)) return s;
  if (stored.language === 'nl' || stored.language === 'en') s.language = stored.language;
  if (typeof stored.theme === 'string') s.theme = stored.theme;
  const timeout = stored.approvalTimeoutSec;
  if (timeout === null || (typeof timeout === 'number' && Number.isInteger(timeout) && timeout >= 10)) s.approvalTimeoutSec = timeout;
  if (typeof stored.autoCompact === 'boolean') s.autoCompact = stored.autoCompact;
  const pct = stored.autoCompactPercent;
  if (typeof pct === 'number' && Number.isInteger(pct) && pct >= COMPACT_PERCENT.min && pct <= COMPACT_PERCENT.max)
    s.autoCompactPercent = pct;
  return s;
}

export const COMPACT_PERCENT = { min: 50, max: 95 } as const;
const DEFAULT_SETTINGS: Settings = {
  language: 'en',
  theme: 'default-dark',
  approvalTimeoutSec: null,
  autoCompact: true,
  autoCompactPercent: 80,
};

export const settingsModule: Module = {
  name: 'settings',
  init(app: App) {
    app.op('settings.get', { scope: 'sessions', handler: () => getSettings(app) });
    app.op('settings.update', {
      scope: 'sessions',
      params: S.obj({
        language: S.optStr({ enum: ['nl', 'en'] }),
        theme: S.optStr({ maxLength: 100 }),
        approvalTimeoutSec: { anyOf: [{ type: 'integer', minimum: 10 }, { type: 'null' }], optional: true },
        autoCompact: S.optBool(),
        autoCompactPercent: S.optInt({ minimum: COMPACT_PERCENT.min, maximum: COMPACT_PERCENT.max }),
      }),
      handler: (patch: Partial<Settings>) => {
        const next = { ...getSettings(app), ...patch };
        app.db
          .prepare(
            "INSERT INTO kv (key, value, updated_at) VALUES ('settings', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
          )
          .run(JSON.stringify(next), new Date().toISOString());
        app.emit('settings.updated', { settings: next });
        return next;
      },
    });
  },
};

/** Never stores secrets or file contents: callers pass a short summary. */
export const auditModule: Module = {
  name: 'audit',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'audit_001',
        sql: 'CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, client_id TEXT NOT NULL, op TEXT NOT NULL, profile_id TEXT, summary TEXT NOT NULL)',
      },
    ]);
    const ins = app.db.prepare('INSERT INTO audit (at, client_id, op, profile_id, summary) VALUES (?, ?, ?, ?, ?)');
    app.audit = (e) => {
      ins.run(new Date().toISOString(), e.clientId, e.op, e.profileId ?? null, e.summary.slice(0, 500));
    };
    app.op('audit.list', {
      scope: 'admin',
      params: S.obj({ limit: S.optInt({ minimum: 1, maximum: 1000 }), before: S.optInt({ minimum: 1 }) }),
      handler: ({ limit = 200, before }: { limit?: number; before?: number }) =>
        app.db
          .prepare(
            'SELECT id, at, client_id AS clientId, op, profile_id AS profileId, summary FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?',
          )
          .all(before ?? Number.MAX_SAFE_INTEGER, limit)
          // rows are untyped columns: spell out the entry instead of casting
          .map(
            (r): AuditEntry => ({
              id: Number(r.id),
              at: String(r.at),
              clientId: String(r.clientId),
              op: String(r.op),
              profileId: r.profileId === null ? null : String(r.profileId),
              summary: String(r.summary),
            }),
          ),
    });
  },
};
