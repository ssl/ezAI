// The MCP servers of a code session's turn: the user's servers for its account, and the session tools of that session.
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { localUrl } from '../../core/config.ts';
import { toolToken } from '../../core/token.ts';
import type { McpLaunch, McpStdioLaunch } from '../../lib/mcp-client.ts';
import { SESSION_TOOLS_SERVER, TOOLS_TOKEN_ENV, TOOLS_URL_ENV } from '../../sessions/session-tools.ts';
import type { SessionRow } from '../../sessions/store.ts';
import type { SessionsCtx } from './context.ts';

const ENTRY = fileURLToPath(
  new URL(`../../sessions/session-tools-main${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url),
);

/** The session tools as an engine starts them for session `sid`; null before the daemon listens. */
export function sessionToolsLaunch(ctx: SessionsCtx, sid: string): McpStdioLaunch | null {
  const { app } = ctx;
  if (!app.port) return null;
  return {
    name: SESSION_TOOLS_SERVER,
    transport: 'stdio',
    command: process.execPath,
    args: [ENTRY],
    env: {
      [TOOLS_URL_ENV]: `${localUrl({ bind: app.config.bind, port: app.port }, 'ws')}/ws`,
      [TOOLS_TOKEN_ENV]: toolToken(app.toolKey(), sid),
    },
  };
}

/** The MCP servers of a code session's turn: the user's, then the session tools; and the key of the two together, which changes with the tools' token after `ezai token --rotate`, so the engine starts them again with the new one. */
export function sessionMcp(ctx: SessionsCtx, row: Pick<SessionRow, 'id' | 'kind' | 'profileId'>) {
  const mcp = ctx.app.services.mcp;
  const own = sessionToolsLaunch(ctx, row.id);
  const userKey = mcp?.keyFor(row.profileId) ?? null;
  const key =
    own || userKey
      ? createHash('sha256')
          .update(JSON.stringify([userKey, own?.env[TOOLS_URL_ENV] ?? null, own?.env[TOOLS_TOKEN_ENV] ?? null]))
          .digest('hex')
          .slice(0, 16)
      : null;
  const servers = async (): Promise<McpLaunch[]> => {
    // a server of the user's that carries the reserved name would stand in for the session tools
    const user = ((await mcp?.launchFor(row.profileId)) ?? []).filter((s) => s.name.toLowerCase() !== SESSION_TOOLS_SERVER);
    return own ? [...user, own] : user;
  };
  return { key, servers };
}
