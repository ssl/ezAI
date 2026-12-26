// Claude Code extras as ops: slash commands, @file search, file rewind, MCP servers.
import { S } from '../../../../protocol/schema.ts';
import { ProtoErr } from '../../core/app.ts';
import { createFileSearch, listCommands } from '../../sessions/workspace.ts';
import { mustGet, type SessionsCtx } from './context.ts';
import { resolveCwd } from './cwd.ts';
import { type IdP, idProps, refId } from './op-params.ts';

export function registerClaudeCodeOps(ctx: SessionsCtx): void {
  const { app, profiles, lives } = ctx;
  const searchFiles = createFileSearch();

  app.op('sessions.commands', {
    scope: 'sessions',
    params: S.obj({ ...idProps, cwd: S.optStr({ maxLength: 4096 }), profileId: S.optStr({ minLength: 1, maxLength: 64 }) }),
    // for an existing session, or for a folder and account on the new-chat screen
    handler: async (p: IdP & { cwd?: string; profileId?: string }) => {
      // the skills of the account are commands too
      const profileId = p.id ? mustGet(ctx, refId(p)).profileId : p.profileId;
      if (profileId) profiles.syncSkills(profileId);
      if (p.id) {
        const id = refId(p);
        const cur = mustGet(ctx, id);
        const own = listCommands(cur.cwd, profiles.configDirFor(cur.profileId));
        // the live Claude Code process knows more (/goal, /review, plugin commands, ...)
        const live = (await ctx.runtimeFor(cur.kind, cur.profileId).commands?.(id)) ?? [];
        const have = new Set(own.map((c) => c.name));
        return {
          commands: [...own, ...live.filter((c) => !have.has(c.name)).map((c) => ({ ...c, kind: 'command' as const }))].sort((a, b) =>
            a.name.localeCompare(b.name),
          ),
        };
      }
      return {
        commands: listCommands(p.cwd ? resolveCwd(app, p.cwd, false) : null, p.profileId ? profiles.configDirFor(p.profileId) : null),
      };
    },
  });

  app.op('sessions.files', {
    scope: 'sessions',
    params: S.obj({ ...idProps, cwd: S.optStr({ maxLength: 4096 }), q: S.str({ maxLength: 200 }) }),
    handler: async (p: IdP & { cwd?: string; q: string }) => {
      const cwd = p.id ? mustGet(ctx, refId(p)).cwd : p.cwd ? resolveCwd(app, p.cwd, false) : null;
      return { files: cwd ? await searchFiles(cwd, p.q) : [] };
    },
  });

  app.op('sessions.rewind', {
    scope: 'sessions',
    params: S.obj({ ...idProps, messageId: S.str({ minLength: 1, maxLength: 64 }), dryRun: S.optBool() }),
    audit: (p: IdP & { dryRun?: boolean }) => `${p.dryRun ? 'preview ' : ''}rewind files of session ${refId(p)}`,
    handler: async (p: IdP & { messageId: string; dryRun?: boolean }) => {
      const id = refId(p);
      const cur = mustGet(ctx, id);
      if (lives.has(id)) throw new ProtoErr('conflict', 'session is running; interrupt it first');
      const rt = ctx.runtimeFor(cur.kind, cur.profileId);
      if (!rt.rewind) throw new ProtoErr('bad_request', 'rewind is only available for Claude Code sessions');
      return rt.rewind(id, p.messageId, !!p.dryRun);
    },
  });

  app.op('sessions.mcp', {
    scope: 'sessions',
    params: S.obj({ ...idProps }),
    handler: async (p: IdP) => {
      const id = refId(p);
      const cur = mustGet(ctx, id);
      const list = (await ctx.runtimeFor(cur.kind, cur.profileId).mcp?.(id)) ?? null;
      return { alive: list !== null, servers: list ?? [] };
    },
  });

  app.op('sessions.mcpToggle', {
    scope: 'sessions',
    params: S.obj({ ...idProps, name: S.str({ minLength: 1, maxLength: 200 }), enabled: S.bool() }),
    audit: (p: IdP & { name: string; enabled: boolean }) =>
      `${p.enabled ? 'enable' : 'disable'} MCP server ${p.name} in session ${refId(p)}`,
    handler: async (p: IdP & { name: string; enabled: boolean }) => {
      const id = refId(p);
      const cur = mustGet(ctx, id);
      if (!(await ctx.runtimeFor(cur.kind, cur.profileId).mcpToggle?.(id, p.name, p.enabled)))
        throw new ProtoErr('conflict', 'Claude Code is not running for this session');
      return {};
    },
  });
}
