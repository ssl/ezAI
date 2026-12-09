import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ezaiHome, loadConfig, type ProfileConfig, saveConfig } from '../core/config.ts';
import { createSecrets } from '../core/secrets.ts';
import { presetOf } from '../lib/api-presets.ts';
import { searchPath } from '../lib/bin-path.ts';
import { errText } from '../lib/errors.ts';
import { instanceLockHolder } from '../lib/instance-lock.ts';
import { modelServerRefusal } from '../lib/model-server.ts';
import { agentCommand, PROVIDERS } from '../lib/providers.ts';
import { resolveClaudeBinary } from '../sessions/claude-runtime.ts';
import { parseArgs } from './args.ts';
import { readSecret } from './stdin.ts';

const run = promisify(execFile);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const USAGE = `usage:
  ezai profile list
  ezai profile add <id> --type claude|chatgpt|google|ollama [--label X] [--color 1-8] [--isolated]
         (claude: setup token is read from stdin; chatgpt/google: sign in from the app afterwards)
  ezai profile remove <id>
  ezai profile test <id>`;

export async function profileCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'list':
      return list();
    case 'add':
      return add(rest);
    case 'remove':
    case 'rm':
      return remove(rest);
    case 'test':
      return test(rest);
    default:
      console.error(USAGE);
      return 2;
  }
}

/** A running daemon saves the config it has in memory, which would undo a change made to the file behind its back. */
function refusedWhileRunning(): boolean {
  const holder = instanceLockHolder(ezaiHome());
  if (!holder) return false;
  console.error(`ezAI is running (pid ${holder.pid}) and would overwrite this change: use Accounts in the app, or stop ezAI first`);
  return true;
}

async function hasToken(p: ProfileConfig): Promise<'yes' | 'no' | 'unknown'> {
  if (!p.secretRef) return 'no';
  try {
    return (await createSecrets().has(p.secretRef)) ? 'yes' : 'no';
  } catch {
    return 'unknown';
  }
}

async function list(): Promise<number> {
  const config = loadConfig();
  const rows: string[][] = [['ID', 'TYPE', 'LABEL', 'COLOR', 'SECRET', 'FLAGS']];
  for (const p of config.profiles) {
    const secret = p.type === 'ollama' ? '-' : p.type === 'claude' || p.type === 'api' ? await hasToken(p) : p.linked ? 'yes' : 'no';
    rows.push([p.id, p.type, p.label, String(p.color), secret, p.isolated ? 'isolated' : '']);
  }
  const width = (i: number) => Math.max(...rows.map((r) => r[i]?.length ?? 0));
  for (const r of rows)
    console.log(
      r
        .map((c, i) => c.padEnd(width(i)))
        .join('  ')
        .trimEnd(),
    );
  return 0;
}

async function add(args: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(args, ['type', 'label', 'color']);
  } catch (e) {
    console.error(errText(e));
    return 2;
  }
  const { positional, flags } = parsed;
  if (flags.token !== undefined) {
    console.error('refusing: never pass the token as an argument; it is read from stdin');
    return 2;
  }
  const id = positional[0];
  const type = flags.type;
  if (!id || !ID_RE.test(id)) {
    console.error('profile id must match [a-z0-9][a-z0-9-]{0,31}');
    return 2;
  }
  if (type !== 'claude' && type !== 'ollama' && type !== 'chatgpt' && type !== 'google') {
    console.error('--type claude|chatgpt|google|ollama is required');
    return 2;
  }
  if (refusedWhileRunning()) return 1;
  const config = loadConfig();
  if (config.profiles.some((p) => p.id === id)) {
    console.error(`profile ${id} already exists`);
    return 1;
  }
  let color: number;
  if (flags.color !== undefined) {
    color = Number(flags.color);
    if (!Number.isInteger(color) || color < 1 || color > 8) {
      console.error('--color must be an integer 1-8');
      return 2;
    }
  } else {
    const used = new Set(config.profiles.map((p) => p.color));
    color = [1, 2, 3, 4, 5, 6, 7, 8].find((c) => !used.has(c)) ?? 1;
  }
  const label = typeof flags.label === 'string' && flags.label ? flags.label : id;
  const profile: ProfileConfig = { id, label, type, color };
  if (type === 'claude') {
    const token = await readSecret(`Setup token for ${id} (from "claude setup-token"): `);
    if (!token) {
      console.error('no token provided on stdin');
      return 1;
    }
    profile.secretRef = `keychain:ezai/${id}`;
    try {
      await createSecrets().set(profile.secretRef, token);
    } catch (e) {
      console.error(`could not store token: ${errText(e)}`);
      return 1;
    }
    if (flags.isolated) profile.isolated = true;
  }
  config.profiles.push(profile);
  saveConfig(config);
  console.log(`profile ${id} added (${type}${profile.secretRef ? ', token stored' : ''})`);
  return 0;
}

async function remove(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) {
    console.error(USAGE);
    return 2;
  }
  if (refusedWhileRunning()) return 1;
  const config = loadConfig();
  const p = config.profiles.find((x) => x.id === id);
  if (!p) {
    console.error(`unknown profile ${id}`);
    return 1;
  }
  if (p.secretRef) await createSecrets().delete(p.secretRef);
  config.profiles = config.profiles.filter((x) => x.id !== id);
  saveConfig(config);
  console.log(`profile ${id} removed`);
  return 0;
}

/** Cheap check, no inference: claude = token present + binary runs; ollama = server reachable. */
async function test(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) {
    console.error(USAGE);
    return 2;
  }
  const config = loadConfig();
  const p = config.profiles.find((x) => x.id === id);
  if (!p) {
    console.error(`unknown profile ${id}`);
    return 1;
  }
  if (p.type === 'ollama') {
    const refused = await modelServerRefusal(config.ollamaUrl, 'Ollama');
    if (refused) {
      console.log(`✗ ${refused}`);
      return 1;
    }
    try {
      const r = await fetch(`${config.ollamaUrl}/api/version`, { signal: AbortSignal.timeout(3000) });
      const v = (await r.json()) as { version?: string };
      console.log(`✓ ollama ${v.version ?? ''} reachable at ${config.ollamaUrl}`);
      return 0;
    } catch (e) {
      console.log(`✗ ollama not reachable at ${config.ollamaUrl}: ${errText(e)}`);
      return 1;
    }
  }
  if (p.type === 'chatgpt' || p.type === 'google') {
    const cmd = agentCommand(p.type, searchPath());
    if (!cmd) {
      console.log(`✗ ${PROVIDERS[p.type].binary} is not installed (run: ${PROVIDERS[p.type].install})`);
      return 1;
    }
    console.log(p.linked ? `✓ ${PROVIDERS[p.type].name} signed in` : '✗ not signed in (sign in under Accounts in the app)');
    return p.linked ? 0 : 1;
  }
  if (p.type === 'api') {
    const def = presetOf(p.preset ?? 'custom');
    const key = await hasToken(p);
    const at = p.baseUrl ?? def.baseUrl;
    if (key === 'yes') console.log(`✓ API key stored (${at})`);
    else if (key === 'no' && !def.needsKey) console.log(`✓ no key needed (${at})`);
    else console.log(key === 'no' ? '✗ no API key stored' : '✗ the token store could not be read');
    return key === 'yes' || (key === 'no' && !def.needsKey) ? 0 : 1;
  }
  const token = await hasToken(p);
  if (token !== 'yes') {
    console.log(
      token === 'no' ? `✗ no token stored for ${id} (run: ezai profile add ${id} --type claude)` : '✗ the token store could not be read',
    );
    return 1;
  }
  console.log('✓ token present');
  try {
    const path = searchPath();
    const { stdout } = await run(resolveClaudeBinary(path) ?? 'claude', ['--version'], {
      env: { ...process.env, PATH: path },
      timeout: 15_000,
    });
    console.log(`✓ claude ${stdout.trim()}`);
    return 0;
  } catch (e) {
    console.log(`✗ claude binary not runnable: ${errText(e)}`);
    return 1;
  }
}
