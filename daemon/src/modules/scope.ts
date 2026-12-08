// Account scopes ('all' or a list of profile ids) as skills and saved prompts store them; memory keeps its own copy.
import type { MemoryScope } from '../../../protocol/index.ts';
import type { Schema } from '../../../protocol/schema.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, ProtoErr } from '../core/app.ts';
import { rows } from '../core/db.ts';

export const scopeSchema = {
  anyOf: [S.str({ enum: ['all'] }), { type: 'array', items: S.str({ minLength: 1, maxLength: 64 }), maxItems: 200 }],
  optional: true,
} satisfies Schema;

export function parseScope(json: string): MemoryScope {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : 'all';
}

export const inScope = (scope: MemoryScope, profileId: string): boolean => scope === 'all' || scope.includes(profileId);

/** The stored form of a scope from a client; undefined when none was given. */
export function checkScope(app: App, scope: MemoryScope | undefined): string | undefined {
  if (scope === undefined) return undefined;
  if (scope === 'all') return JSON.stringify('all');
  const ids = [...new Set(scope)];
  if (!ids.length) throw new ProtoErr('bad_request', 'scope: pick at least one account, or all');
  const have = new Set(app.config.profiles.map((p) => p.id));
  const unknown = ids.find((id) => !have.has(id));
  if (unknown) throw new ProtoErr('not_found', `unknown profile ${unknown}`);
  return JSON.stringify(ids);
}

/**
 * Takes removed accounts out of every stored list, also ones removed while the daemon was down (the CLI edits the config
 * directly). `changed` runs after a removal through the app changed a list.
 */
export function forgetRemovedAccounts(app: App, table: string, changed: () => void): void {
  const forget = (keep: (id: string) => boolean): boolean => {
    let any = false;
    for (const r of rows<{ id: string; scope: string }>(app.db, `SELECT id, scope FROM ${table}`)) {
      const scope = parseScope(r.scope);
      if (scope === 'all' || scope.every(keep)) continue;
      app.db.prepare(`UPDATE ${table} SET scope = ? WHERE id = ?`).run(JSON.stringify(scope.filter(keep)), r.id);
      any = true;
    }
    return any;
  };
  const present = new Set(app.config.profiles.map((p) => p.id));
  forget((id) => present.has(id));
  app.bus.on('profile.removed', (id: string) => {
    if (forget((x) => x !== id)) changed();
  });
}
