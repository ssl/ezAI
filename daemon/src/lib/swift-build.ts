// Small Swift programs the daemon compiles with the system swiftc on first use (computer use, live dictation): the source
// ships as text, the binary is kept in the ezAI home under a name made of the source's hash.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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

const BUILD_TIMEOUT_MS = 180_000;
const STALE_MS = 60 * 60 * 1000;

async function systemSwiftc(args: string[]): Promise<void> {
  // without the command line tools the swiftc shim opens an install dialog; xcode-select -p only answers
  if ((await execRun('xcode-select', ['-p'])).code !== 0) throw new Error('the command line tools are not installed');
  const r = await execRun('swiftc', args, { timeout: BUILD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim() || `exit code ${r.code}`);
}

export interface SwiftBinary {
  /** The folder the binary is kept in. */
  dir: string;
  /** Binaries are named `<prefix>-<hash of the source>`. */
  prefix: string;
  source: string;
  swiftc?: (args: string[]) => Promise<void>;
}

const building = new Map<string, Promise<string>>();

/** The path of the binary of `source`, compiled on first use and reused while the source stays the same. Rejects with the first lines of what swiftc said. */
export function ensureSwiftBinary(b: SwiftBinary): Promise<string> {
  const name = `${b.prefix}-${createHash('sha256').update(b.source).digest('hex').slice(0, 16)}`;
  const path = join(b.dir, name);
  let p = building.get(path);
  if (!p) {
    p = build(b, name).finally(() => building.delete(path));
    building.set(path, p);
  }
  return p;
}

async function build(b: SwiftBinary, name: string): Promise<string> {
  await mkdir(b.dir, { recursive: true, mode: 0o700 });
  await chmod(b.dir, 0o700);
  const path = join(b.dir, name);
  if (!existsSync(path)) {
    // a half build is never at the final name: compile to a temp name, then rename
    const tmp = join(b.dir, `${name}.${process.pid}-${randomBytes(4).toString('hex')}`);
    const src = `${tmp}.swift`;
    try {
      await writeFile(src, b.source, { mode: 0o600 });
      await (b.swiftc ?? systemSwiftc)(['-O', '-o', tmp, src]);
      await chmod(tmp, 0o700);
      await rename(tmp, path);
    } catch (e) {
      throw new Error((e instanceof Error ? e.message : String(e)).split('\n').slice(0, 8).join('\n'));
    } finally {
      await rm(src, { force: true });
      await rm(tmp, { force: true });
    }
  }
  await prune(b.dir, b.prefix, name);
  return path;
}

/** Removes binaries of other sources, and temp files a killed build left behind. */
async function prune(dir: string, prefix: string, keep: string): Promise<void> {
  const built = new RegExp(`^${prefix}-[0-9a-f]{16}$`);
  for (const f of await readdir(dir)) {
    if (f === keep || !f.startsWith(`${prefix}-`)) continue;
    const p = join(dir, f);
    const old = built.test(f) || Date.now() - ((await stat(p).catch(() => null))?.mtimeMs ?? Date.now()) > STALE_MS;
    if (old) await rm(p, { force: true });
  }
}
