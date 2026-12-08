import type { MemoryBlock, MemoryScope } from '../../../protocol/index.ts';
import { S, type Schema } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { migrate, row, rows } from '../core/db.ts';

export interface MemoryService {
  /** What the sessions of this account are told, null when no enabled block applies. */
  textFor(profileId: string): string | null;
}

export const MEMORY_LIMITS = { blocks: 50, title: 200, text: 10_000, total: 40_000 } as const;
export const MEMORY_HEADER = 'Memory from ezAI (set by the user):';

interface Row {
  id: string;
  title: string;
  text: string;
  enabled: number;
  scope: string;
  position: number;
  created_at: string;
  updated_at: string;
}

function parseScope(json: string): MemoryScope {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : 'all';
}

const toBlock = (r: Row): MemoryBlock => ({
  id: r.id,
  title: r.title,
  text: r.text,
  enabled: !!r.enabled,
  scope: parseScope(r.scope),
  order: r.position,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const appliesTo = (b: MemoryBlock, profileId: string): boolean => b.enabled && (b.scope === 'all' || b.scope.includes(profileId));

/** The header, then each enabled block of the account in order. */
export function memoryText(blocks: MemoryBlock[], profileId: string): string | null {
  const mine = blocks.filter((b) => appliesTo(b, profileId));
  if (!mine.length) return null;
  return [MEMORY_HEADER, ...mine.map((b) => `## ${b.title}\n${b.text.trim()}`)].join('\n\n');
}

interface Fields {
  title: string;
  text: string;
  enabled?: boolean;
  scope?: MemoryScope;
}

export const memoryModule: Module = {
  name: 'memory',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'memory_001',
        sql: `CREATE TABLE memory_blocks (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
          scope TEXT NOT NULL DEFAULT '"all"', position INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      },
    ]);
    const all = () => rows<Row>(app.db, 'SELECT * FROM memory_blocks ORDER BY position, created_at').map(toBlock);
    const must = (id: string): Row => {
      const r = row<Row>(app.db, 'SELECT * FROM memory_blocks WHERE id = ?', id);
      if (!r) throw new ProtoErr('not_found', `unknown memory block ${id}`);
      return r;
    };
    const changed = () => app.emit('memory.updated', { blocks: all() }, 'sessions');

    const setScope = app.db.prepare('UPDATE memory_blocks SET scope = ? WHERE id = ?');
    /** Takes an account out of every list; 'all' stays 'all'. */
    const forget = (keep: (profileId: string) => boolean): boolean => {
      let any = false;
      for (const b of all()) {
        if (b.scope === 'all' || b.scope.every(keep)) continue;
        setScope.run(JSON.stringify(b.scope.filter(keep)), b.id);
        any = true;
      }
      return any;
    };
    // an account removed while the daemon was down (the CLI edits the config directly)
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
    /** Trims, refuses what is empty, and keeps the total within what a turn can carry. */
    const checkText = (title: string, text: string, without?: string) => {
      if (!title.trim()) throw new ProtoErr('bad_request', 'title: empty');
      if (!text.trim()) throw new ProtoErr('bad_request', 'text: empty');
      const total = all().reduce((n, b) => n + (b.id === without ? 0 : b.text.length), text.length);
      if (total > MEMORY_LIMITS.total)
        throw new ProtoErr('bad_request', `memory is limited to ${MEMORY_LIMITS.total} characters over all blocks`);
    };

    app.services.memory = { textFor: (profileId) => memoryText(all(), profileId) };

    const fields = {
      title: S.str({ minLength: 1, maxLength: MEMORY_LIMITS.title }),
      text: S.str({ minLength: 1, maxLength: MEMORY_LIMITS.text }),
      enabled: S.optBool(),
      scope: {
        anyOf: [S.str({ enum: ['all'] }), { type: 'array', items: S.str({ minLength: 1, maxLength: 64 }), maxItems: 200 }],
        optional: true,
      } satisfies Schema,
    };
    const id = S.str({ minLength: 1, maxLength: 64 });

    app.op('memory.list', { scope: 'sessions', handler: () => all() });

    app.op('memory.create', {
      scope: 'sessions',
      params: S.obj(fields),
      audit: (p: Fields) => `create memory block "${p.title.slice(0, 80)}"`,
      handler: (p: Fields) => {
        if (all().length >= MEMORY_LIMITS.blocks) throw new ProtoErr('bad_request', `at most ${MEMORY_LIMITS.blocks} memory blocks`);
        checkText(p.title, p.text);
        const scope = checkScope(p.scope) ?? JSON.stringify('all');
        const bid = app.newId();
        const t = new Date().toISOString();
        const last = row<{ n: number | null }>(app.db, 'SELECT MAX(position) AS n FROM memory_blocks')?.n ?? -1;
        app.db
          .prepare(
            'INSERT INTO memory_blocks (id, title, text, enabled, scope, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(bid, p.title.trim(), p.text, p.enabled === false ? 0 : 1, scope, last + 1, t, t);
        changed();
        return toBlock(must(bid));
      },
    });

    app.op('memory.update', {
      scope: 'sessions',
      params: S.obj({ id, ...S.partial(fields) }),
      audit: (p: { id: string }) => `update memory block ${p.id}`,
      handler: (p: { id: string } & Partial<Fields>) => {
        const cur = must(p.id);
        const title = p.title ?? cur.title;
        const text = p.text ?? cur.text;
        checkText(title, text, cur.id);
        const scope = checkScope(p.scope) ?? cur.scope;
        const enabled = p.enabled ?? !!cur.enabled;
        app.db
          .prepare('UPDATE memory_blocks SET title = ?, text = ?, enabled = ?, scope = ?, updated_at = ? WHERE id = ?')
          .run(title.trim(), text, enabled ? 1 : 0, scope, new Date().toISOString(), p.id);
        changed();
        return toBlock(must(p.id));
      },
    });

    app.op('memory.delete', {
      scope: 'sessions',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `delete memory block ${p.id}`,
      handler: ({ id }: { id: string }) => {
        must(id);
        app.db.prepare('DELETE FROM memory_blocks WHERE id = ?').run(id);
        changed();
        return {};
      },
    });

    app.op('memory.reorder', {
      scope: 'sessions',
      params: S.obj({ ids: { type: 'array', items: id, maxItems: MEMORY_LIMITS.blocks } }),
      audit: () => 'reorder memory blocks',
      handler: ({ ids }: { ids: string[] }) => {
        const have = all().map((b) => b.id);
        if (ids.length !== have.length || new Set(ids).size !== ids.length || !ids.every((x) => have.includes(x)))
          throw new ProtoErr('bad_request', 'ids: must list every memory block once');
        const set = app.db.prepare('UPDATE memory_blocks SET position = ? WHERE id = ?');
        app.db.exec('BEGIN');
        try {
          for (const [i, x] of ids.entries()) set.run(i, x);
          app.db.exec('COMMIT');
        } catch (e) {
          app.db.exec('ROLLBACK');
          throw e;
        }
        changed();
        return all();
      },
    });
  },
};
