// Saved prompts: text the user calls with /name in any session. The app puts the text in the message before sending, so every
// engine gets it as a plain message; the daemon only stores them.
import type { AccountScope, SavedPrompt } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { migrate, row, rows } from '../core/db.ts';
import { checkScope, forgetRemovedAccounts, parseScope, scopeSchema } from './scope.ts';

export const PROMPT_LIMITS = { prompts: 200, name: 64, description: 300, text: 20_000 } as const;
export const PROMPT_NAME = /^[a-z0-9][a-z0-9_-]*$/;
/** The commands the app runs itself (web/components/session/commands.js BUILTINS): a prompt cannot take their place. */
export const RESERVED_PROMPT_NAMES = ['clear', 'model', 'mode', 'effort', 'rename', 'archive', 'export', 'cost', 'mcp', 'help'];

interface Row {
  id: string;
  name: string;
  description: string;
  text: string;
  scope: string;
  created_at: string;
  updated_at: string;
}

const toPrompt = (r: Row): SavedPrompt => ({
  id: r.id,
  name: r.name,
  description: r.description,
  text: r.text,
  scope: parseScope(r.scope),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

interface Fields {
  name: string;
  description?: string;
  text: string;
  scope?: AccountScope;
}

export const promptsModule: Module = {
  name: 'prompts',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'prompts_001',
        sql: `CREATE TABLE saved_prompts (
          id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL, text TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT '"all"', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      },
    ]);
    const all = () => rows<Row>(app.db, 'SELECT * FROM saved_prompts ORDER BY name').map(toPrompt);
    const must = (id: string): Row => {
      const r = row<Row>(app.db, 'SELECT * FROM saved_prompts WHERE id = ?', id);
      if (!r) throw new ProtoErr('not_found', `unknown prompt ${id}`);
      return r;
    };
    const changed = () => app.emit('prompts.updated', { prompts: all() }, 'sessions');
    forgetRemovedAccounts(app, 'saved_prompts', changed);

    const checkName = (name: string, without?: string): string => {
      const n = name.trim().replace(/^\//, '');
      if (!PROMPT_NAME.test(n) || n.length > PROMPT_LIMITS.name)
        throw new ProtoErr('bad_request', 'name: lower-case letters, digits, - and _, starting with a letter or digit');
      if (RESERVED_PROMPT_NAMES.includes(n)) throw new ProtoErr('bad_request', `name: /${n} is a command of ezAI itself`);
      const other = row<{ id: string }>(app.db, 'SELECT id FROM saved_prompts WHERE name = ?', n);
      if (other && other.id !== without) throw new ProtoErr('conflict', `a prompt named ${n} exists already`);
      return n;
    };
    const checkText = (text: string) => {
      if (!text.trim()) throw new ProtoErr('bad_request', 'text: empty');
    };

    const fields = {
      name: S.str({ minLength: 1, maxLength: PROMPT_LIMITS.name + 1 }),
      description: S.optStr({ maxLength: PROMPT_LIMITS.description }),
      text: S.str({ minLength: 1, maxLength: PROMPT_LIMITS.text }),
      scope: scopeSchema,
    };
    const id = S.str({ minLength: 1, maxLength: 64 });

    app.op('prompts.list', { scope: 'sessions', handler: () => all() });

    app.op('prompts.create', {
      scope: 'sessions',
      params: S.obj(fields),
      audit: (p: Fields) => `create prompt /${p.name.slice(0, 80)}`,
      handler: (p: Fields) => {
        if (all().length >= PROMPT_LIMITS.prompts) throw new ProtoErr('bad_request', `at most ${PROMPT_LIMITS.prompts} prompts`);
        const name = checkName(p.name);
        checkText(p.text);
        const scope = checkScope(app, p.scope) ?? JSON.stringify('all');
        const pid = app.newId();
        const t = new Date().toISOString();
        app.db
          .prepare('INSERT INTO saved_prompts (id, name, description, text, scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(pid, name, (p.description ?? '').trim(), p.text, scope, t, t);
        changed();
        return toPrompt(must(pid));
      },
    });

    app.op('prompts.update', {
      scope: 'sessions',
      params: S.obj({ id, ...S.partial(fields) }),
      audit: (p: { id: string }) => `update prompt ${p.id}`,
      handler: (p: { id: string } & Partial<Fields>) => {
        const cur = must(p.id);
        const name = p.name === undefined ? cur.name : checkName(p.name, cur.id);
        const text = p.text ?? cur.text;
        checkText(text);
        const scope = checkScope(app, p.scope) ?? cur.scope;
        app.db
          .prepare('UPDATE saved_prompts SET name = ?, description = ?, text = ?, scope = ?, updated_at = ? WHERE id = ?')
          .run(name, (p.description ?? cur.description).trim(), text, scope, new Date().toISOString(), p.id);
        changed();
        return toPrompt(must(p.id));
      },
    });

    app.op('prompts.delete', {
      scope: 'sessions',
      params: S.obj({ id }),
      audit: (p: { id: string }) => `delete prompt ${p.id}`,
      handler: ({ id }: { id: string }) => {
        must(id);
        app.db.prepare('DELETE FROM saved_prompts WHERE id = ?').run(id);
        changed();
        return {};
      },
    });
  },
};
