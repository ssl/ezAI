import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ezaiHome } from '../../core/config.ts';
import { ComputerError } from './driver.ts';
import { HELPER_SWIFT } from './helper-source.ts';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs a program without a shell, `input` on its stdin. Resolves with its exit code; rejects only when it could not start or ran out of time. */
export type Exec = (file: string, args: string[], opts?: { timeout?: number; maxBuffer?: number; input?: string }) => Promise<ExecResult>;

export const execRun: Exec = (file, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { timeout: opts.timeout ?? 15_000, maxBuffer: opts.maxBuffer ?? 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') reject(err);
        else resolve({ code: err ? Number(err.code) : 0, stdout, stderr });
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });

export interface HelperOptions {
  /** The ezAI home; the helper goes in its `computer` folder. */
  home?: string;
  source?: string;
  swiftc?: (args: string[]) => Promise<void>;
}

const BUILD_TIMEOUT_MS = 180_000;
const STALE_MS = 60 * 60 * 1000;

async function systemSwiftc(args: string[]): Promise<void> {
  // without the command line tools the swiftc shim opens an install dialog; xcode-select -p only answers
  if ((await execRun('xcode-select', ['-p'])).code !== 0) throw new Error('the command line tools are not installed');
  const r = await execRun('swiftc', args, { timeout: BUILD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim() || `exit code ${r.code}`);
}

const building = new Map<string, Promise<string>>();

/** The path of the helper binary, compiled with the system swiftc on first use and reused while the source stays the same. */
export function ensureHelper(opts: HelperOptions = {}): Promise<string> {
  const source = opts.source ?? HELPER_SWIFT;
  const dir = join(opts.home ?? ezaiHome(), 'computer');
  const name = `helper-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`;
  const path = join(dir, name);
  let p = building.get(path);
  if (!p) {
    p = build(dir, name, source, opts.swiftc ?? systemSwiftc).finally(() => building.delete(path));
    building.set(path, p);
  }
  return p;
}

async function build(dir: string, name: string, source: string, swiftc: (args: string[]) => Promise<void>): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const path = join(dir, name);
  if (!existsSync(path)) {
    // a half build is never at the final name: compile to a temp name, then rename
    const tmp = join(dir, `${name}.${process.pid}-${randomBytes(4).toString('hex')}`);
    const src = `${tmp}.swift`;
    try {
      await writeFile(src, source, { mode: 0o600 });
      await swiftc(['-O', '-o', tmp, src]);
      await chmod(tmp, 0o700);
      await rename(tmp, path);
    } catch (e) {
      const out = (e instanceof Error ? e.message : String(e)).split('\n').slice(0, 8).join('\n');
      throw new ComputerError(
        'helper',
        `swiftc failed to build the computer use helper. Install the command line tools with \`xcode-select --install\` and try again.\n${out}`,
      );
    } finally {
      await rm(src, { force: true });
      await rm(tmp, { force: true });
    }
  }
  await prune(dir, name);
  return path;
}

/** Removes helpers of other sources, and temp files a killed build left behind. */
async function prune(dir: string, keep: string): Promise<void> {
  for (const f of await readdir(dir)) {
    if (f === keep || !f.startsWith('helper-')) continue;
    const p = join(dir, f);
    const old = /^helper-[0-9a-f]{16}$/.test(f) || Date.now() - ((await stat(p).catch(() => null))?.mtimeMs ?? Date.now()) > STALE_MS;
    if (old) await rm(p, { force: true });
  }
}

export const ACCESSIBILITY_MESSAGE =
  'Accessibility permission is missing. Allow the app that runs ezAI (the ezAI app, or the terminal or node process that started it) in System Settings > Privacy & Security > Accessibility, then try again.';
export const SCREEN_MESSAGE =
  'Screen Recording permission is missing. Allow the app that runs ezAI (the ezAI app, or the terminal or node process that started it) in System Settings > Privacy & Security > Screen Recording, then try again.';

export interface RunHelperOptions extends HelperOptions {
  /** A helper binary to use as is, skipping the build. */
  path?: string;
  exec?: Exec;
}

/** Runs one helper command and returns its JSON reply. The command goes on stdin: text to type must not show in `ps`. */
export async function runHelper<T = Record<string, unknown>>(cmd: object, opts: RunHelperOptions = {}): Promise<T> {
  const path = opts.path ?? (await ensureHelper(opts));
  let r: ExecResult;
  try {
    r = await (opts.exec ?? execRun)(path, [], { timeout: 15_000, maxBuffer: 64 * 1024, input: JSON.stringify(cmd) });
  } catch (e) {
    throw new ComputerError('helper', `The computer use helper did not run: ${e instanceof Error ? e.message : String(e)}`);
  }
  const line = r.stdout.trim().split('\n').pop() ?? '';
  let reply: unknown;
  try {
    reply = JSON.parse(line);
  } catch {
    reply = null;
  }
  const obj = reply && typeof reply === 'object' && !Array.isArray(reply) ? (reply as Record<string, unknown>) : null;
  if (r.code === 0 && obj && !('error' in obj)) return obj as T;
  if (obj?.error === 'accessibility') throw new ComputerError('accessibility', ACCESSIBILITY_MESSAGE);
  if (obj?.error === 'screen') throw new ComputerError('screen', SCREEN_MESSAGE);
  const why = typeof obj?.message === 'string' ? obj.message : r.stderr.trim().split('\n')[0] || `exit code ${r.code}`;
  throw new ComputerError('helper', `The computer use helper failed: ${why}`);
}
