import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { loadConfig, localUrl } from '../core/config.ts';
import { createSecrets } from '../core/secrets.ts';
import { searchPath } from '../lib/bin-path.ts';
import { errText } from '../lib/errors.ts';
import { modelServerRefusal } from '../lib/model-server.ts';
import { agentCommand, PROVIDERS } from '../lib/providers.ts';
import { resolveClaudeBinary } from '../sessions/claude-runtime.ts';

const run = promisify(execFile);

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  critical: boolean;
}

function nodeVersionOk(v: string): boolean {
  const [maj = 0, min = 0] = v.split('.').map(Number);
  return maj > 24 || (maj === 24 && min >= 11);
}

function portFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

async function runChecks(): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string, critical = true) => checks.push({ name, ok, detail, critical });
  const config = loadConfig();

  add('node', nodeVersionOk(process.versions.node), `v${process.versions.node} (need >= 24.11)`);

  try {
    const path = searchPath();
    const { stdout } = await run(resolveClaudeBinary(path) ?? 'claude', ['--version'], {
      env: { ...process.env, PATH: path },
      timeout: 15_000,
    });
    add('claude binary', true, stdout.trim());
  } catch {
    add('claude binary', false, 'claude not found or not runnable (install Claude Code)');
  }

  const ollamaRefused = await modelServerRefusal(config.ollamaUrl, 'Ollama');
  if (ollamaRefused) add('ollama', false, `${ollamaRefused} (local models unavailable)`, false);
  else
    try {
      const r = await fetch(`${config.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(3000) });
      const j = (await r.json()) as { models?: unknown[] };
      add('ollama', true, `${config.ollamaUrl}, ${j.models?.length ?? 0} models`, false);
    } catch {
      add('ollama', false, `not reachable at ${config.ollamaUrl} (local models unavailable)`, false);
    }

  for (const type of ['chatgpt', 'google'] as const) {
    const def = PROVIDERS[type];
    const cmd = agentCommand(type, searchPath());
    add(`${def.binary} (${def.name})`, !!cmd, cmd ? cmd.command : `not installed (run: ${def.install})`, false);
  }

  const secrets = createSecrets();
  const claudeProfiles = config.profiles.filter((p) => p.type === 'claude');
  if (claudeProfiles.length === 0) add('token', false, 'no claude profiles configured (run: ezai profile add <id> --type claude)', false);
  for (const p of claudeProfiles) {
    try {
      const ref = p.secretRef && (await secrets.has(p.secretRef)) ? p.secretRef : null;
      add(`token ${p.id}`, !!ref, ref ?? `no token for ${p.id} (run: ezai profile add ${p.id} --type claude)`, false);
    } catch (e) {
      add(`token ${p.id}`, false, errText(e), false);
    }
  }

  let daemon: { version?: string } | null = null;
  try {
    const r = await fetch(`${localUrl(config)}/healthz`, { signal: AbortSignal.timeout(2000) });
    const j = (await r.json()) as { ok?: boolean; version?: string; protocol?: number };
    if (j.ok && j.protocol !== undefined) daemon = j;
  } catch {}
  if (daemon) add('port', true, `${config.port}: ezai daemon running (v${daemon.version})`);
  else if (await portFree(config.port, config.bind)) add('port', true, `${config.port} is free`);
  else add('port', false, `${config.port} is in use by another process`);
  return checks;
}

export async function doctorCommand(_args: string[]): Promise<number> {
  const checks = await runChecks();
  for (const c of checks) console.log(`${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}${!c.ok && !c.critical ? ' [optional]' : ''}`);
  const failed = checks.filter((c) => !c.ok && c.critical);
  if (failed.length) {
    console.log(`\n${failed.length} critical check(s) failed`);
    return 1;
  }
  return 0;
}
