// A local model server (Ollama, LM Studio, vLLM) gets the whole conversation and answers with tool calls, and another account on
// this machine can listen on its loopback port while it is not running. So ezAI uses one only when its listener is this user's.
import { readFile } from 'node:fs/promises';
import { ProtoErr } from '../core/app.ts';
import { type ListenerIo, listenerOwner } from './listener.ts';

const OK_TTL_MS = 10_000;

/** `io` and the cache are replaced in tests. */
export const modelServerChecks: { io: ListenerIo | undefined; ok: Map<string, number> } = { io: undefined, ok: new Map() };

/** Whether `hostname` (as `URL` gives it) is this machine. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h === '::1' || h === '::' || h === '0.0.0.0') return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(h)) return true;
  // `URL` writes ::ffff:127.0.0.1 as ::ffff:7f00:1
  return /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h);
}

/**
 * Accounts besides one's own whose listeners are used: root, which can read every session anyway, and on Linux the `ollama`
 * system user that Ollama's official install runs the server as.
 */
async function trustedUids(platform: string, read: (file: string) => Promise<string>): Promise<number[]> {
  if (platform !== 'linux') return [0];
  const passwd = await read('/etc/passwd').catch(() => '');
  const ollama = /^ollama:[^:]*:(\d+):/m.exec(passwd)?.[1];
  return ollama ? [0, Number(ollama)] : [0];
}

/** Why `url` must not be used, or null when it is not on this machine or its listener is this user's (or a trusted one's). */
export async function modelServerRefusal(url: string, name: string): Promise<string | null> {
  const u = new URL(url);
  if (!isLoopbackHost(u.hostname)) return null;
  const io = modelServerChecks.io ?? {};
  const key = u.host;
  if ((modelServerChecks.ok.get(key) ?? 0) > Date.now()) return null;
  const platform = io.platform ?? process.platform;
  const read = io.read ?? ((f: string) => readFile(f, 'utf8'));
  let owner: string | null;
  try {
    owner = await listenerOwner(url, { ...io, trusted: io.trusted ?? (await trustedUids(platform, read)) });
  } catch (e) {
    return `Could not check who listens on ${key} (${e instanceof Error ? e.message : String(e)}), so ${name} was not used.`;
  }
  // macOS shows only one's own sockets, so another account's listener looks like none
  if (owner === 'none') return `${name[0]?.toUpperCase()}${name.slice(1)} is not reachable at ${key}: nothing of yours listens there.`;
  if (owner === 'foreign')
    return `Port ${u.port || (u.protocol === 'https:' ? '443' : '80')} on ${u.hostname} is held by another user's process, so ${name} there was not used.`;
  modelServerChecks.ok.set(key, Date.now() + OK_TTL_MS);
  return null;
}

/** Throws `unavailable` with the reason when `url` must not be used. */
export async function assertModelServer(url: string, name: string): Promise<void> {
  const why = await modelServerRefusal(url, name);
  if (why) throw new ProtoErr('unavailable', why);
}
