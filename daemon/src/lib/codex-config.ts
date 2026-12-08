// CODEX_HOME/config.toml of an API account: one model provider that points Codex at the account's endpoint. The file names the
// env variable that holds the key and never the key itself.
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodexWireApi } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';

/** 'openai' is reserved by Codex for its own provider. */
export const CODEX_PROVIDER = 'ezai';
export const CODEX_KEY_ENV = 'EZAI_API_KEY';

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
    '',
  ].join('\n');
}

/** Atomic: Codex never reads half a file. */
export function writeCodexConfig(dir: string, p: CodexProvider): void {
  const text = codexConfig(p);
  const file = join(dir, 'config.toml');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}
