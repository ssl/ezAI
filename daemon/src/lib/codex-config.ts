// CODEX_HOME/config.toml of an API account: one model provider that points Codex at the account's endpoint. The file names the
// env variable that holds the key and never the key itself.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodexWireApi } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import { SESSION_TOOL_LIMITS, SESSION_TOOLS_SERVER } from '../sessions/session-tools.ts';
import { writeAtomic } from './fs.ts';
import type { McpLaunch } from './mcp-client.ts';

/** 'openai' is reserved by Codex for its own provider. */
export const CODEX_PROVIDER = 'ezai';
export const CODEX_KEY_ENV = 'EZAI_API_KEY';
/**
 * How long a stream may stay silent before Codex gives it up and retries. Codex's own 5 minutes are too short for a server on
 * your own hardware: it streams nothing while it reads a long prompt, and every retry reads it from the start again.
 */
export const CODEX_STREAM_IDLE_MS = 30 * 60_000;

export interface CodexProvider {
  label: string;
  baseUrl: string;
  wireApi: CodexWireApi;
  withKey: boolean;
}

/** A TOML basic string; JSON's escapes are valid TOML for everything left once control characters are refused. */
function tomlString(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (/[\u0000-\u001f\u007f]/.test(s) || !s.isWellFormed()) throw new ProtoErr('bad_request', 'a Codex setting holds a control character');
  return JSON.stringify(s);
}

/** A label is free text; the config only shows it. */
export function codexLabel(label: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: replacing them is the point
  return label.toWellFormed().replace(/[\u0000-\u001f\u007f]/g, ' ');
}

export function codexConfig(p: CodexProvider): string {
  return [
    '# Written by ezAI for this account; changes are overwritten.',
    `model_provider = ${tomlString(CODEX_PROVIDER)}`,
    '',
    `[model_providers.${CODEX_PROVIDER}]`,
    `name = ${tomlString(p.label)}`,
    `base_url = ${tomlString(p.baseUrl)}`,
    ...(p.withKey ? [`env_key = ${tomlString(CODEX_KEY_ENV)}`] : []),
    `wire_api = ${tomlString(p.wireApi)}`,
    `stream_idle_timeout_ms = ${CODEX_STREAM_IDLE_MS}`,
    '',
  ].join('\n');
}

const readConfig = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');

/** The provider, and the MCP servers ezAI put in the file before. */
export function writeCodexConfig(dir: string, p: CodexProvider): void {
  const file = join(dir, 'config.toml');
  writeAtomic(file, withMcpBlock(codexConfig(p), mcpBlockOf(readConfig(file))), 0o600);
}

// The MCP servers of ezAI's MCP page: one block at the end of config.toml, replaced as a whole, so the rest of the file stays.
const MCP_BEGIN = '# ezAI MCP servers (from the MCP servers page; changes are overwritten)';
const MCP_END = '# end of ezAI MCP servers';
/** Prefix of the variables in Codex's environment that hold the secrets of these servers; the file only names them. */
export const CODEX_MCP_SECRET = 'EZAI_MCP_SECRET_';

function mcpBlockOf(text: string): string {
  const from = text.indexOf(MCP_BEGIN);
  const to = text.indexOf(MCP_END, from);
  return from < 0 || to < 0 ? '' : text.slice(from, to + MCP_END.length);
}

function withMcpBlock(text: string, block: string): string {
  const old = mcpBlockOf(text);
  const rest = (old ? text.replace(old, '') : text).replace(/\n+$/, '');
  return block ? `${rest}${rest ? '\n\n' : ''}${block}\n` : rest ? `${rest}\n` : '';
}

const tomlArray = (xs: string[]) => `[${xs.map(tomlString).join(', ')}]`;
const tomlInline = (m: Record<string, string>) =>
  `{ ${Object.entries(m)
    .map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`)
    .join(', ')} }`;

/**
 * The block for `servers` and the environment Codex needs for it. Secrets stay out of the file: a header names the variable
 * that holds it (`env_http_headers`); a stdio server gets its variables through a shell that copies them from those Codex
 * passes on (`env_vars`), so they keep their own names without touching Codex's environment. Codex has no client for the
 * older SSE transport, so those servers are left out.
 */
export function codexMcp(servers: McpLaunch[]): { block: string; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const secret = (value: string): string => {
    const name = `${CODEX_MCP_SECRET}${Object.keys(env).length}`;
    env[name] = value;
    return name;
  };
  const tables: string[] = [];
  for (const s of servers) {
    const lines = [`[mcp_servers.${s.name}]`];
    if (s.transport === 'stdio') {
      const vars = Object.entries(s.env).map(([k, v]) => [k, secret(v)] as const);
      if (vars.length) {
        const copy = vars.map(([k, from]) => `${k}="$${from}"`).join(' ');
        const script = `export ${copy}; unset ${vars.map(([, from]) => from).join(' ')}; exec "$0" "$@"`;
        lines.push(
          `command = ${tomlString('/bin/sh')}`,
          `args = ${tomlArray(['-c', script, s.command, ...s.args])}`,
          `env_vars = ${tomlArray(vars.map(([, from]) => from))}`,
        );
      } else lines.push(`command = ${tomlString(s.command)}`, `args = ${tomlArray(s.args)}`);
    } else if (s.transport === 'http') {
      lines.push(`url = ${tomlString(s.url)}`);
      const headers = Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k, secret(v)]));
      if (Object.keys(headers).length) lines.push(`env_http_headers = ${tomlInline(headers)}`);
    } else continue;
    // every call goes to ezAI, which applies the session's permission mode and allow rules
    lines.push(`default_tools_approval_mode = ${tomlString('prompt')}`);
    // ask_session waits for another session's turn, longer than Codex's own minute
    if (s.name === SESSION_TOOLS_SERVER) lines.push(`tool_timeout_sec = ${SESSION_TOOL_LIMITS.askMaxSec + 60}`);
    tables.push(lines.join('\n'));
  }
  return { block: tables.length ? [MCP_BEGIN, ...tables, MCP_END].join('\n\n') : '', env };
}

/** Puts the block of `servers` into dir/config.toml (or takes it out) and answers the variables Codex has to be started with. */
export function writeCodexMcp(dir: string, servers: McpLaunch[]): Record<string, string> {
  const { block, env } = codexMcp(servers);
  const file = join(dir, 'config.toml');
  const now = readConfig(file);
  const next = withMcpBlock(now, block);
  if (next !== now) writeAtomic(file, next, 0o600);
  return env;
}

/** The variable in Codex's environment that holds the Authorization header of the side browser's server. */
export const CODEX_BROWSER_AUTH = 'EZAI_BROWSER_AUTH';

/**
 * The side browser as an MCP server of one thread (`config` of thread/start and thread/resume), not in config.toml: that file
 * belongs to the account, and each session has a browser of its own. Every call goes to ezAI's approval, as for the servers
 * above; a page can take a while to load, so a call may run two minutes.
 */
export function codexBrowserConfig(url: string): Record<string, unknown> {
  return {
    'mcp_servers.browser': {
      url,
      env_http_headers: { Authorization: CODEX_BROWSER_AUTH },
      default_tools_approval_mode: 'prompt',
      tool_timeout_sec: 120,
    },
  };
}
