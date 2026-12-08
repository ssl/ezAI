import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import { ensureHome, ezaiHome } from './config.ts';

const run = promisify(execFile);

/** On macOS backed by the Keychain (secretRef "keychain:<service>/<account>"); elsewhere, or with EZAI_SECRETS=file, by a private JSON file in EZAI_HOME. */
export interface Secrets {
  get(ref: string): Promise<string | null>;
  set(ref: string, value: string): Promise<void>;
  delete(ref: string): Promise<void>;
  /** Rejects, like `get`, when the store cannot be read: a locked keychain is not an account without a token. */
  has(ref: string): Promise<boolean>;
}

function parseRef(ref: string): { service: string; account: string } {
  const [, service, account] = /^keychain:([^/]+)\/(.+)$/.exec(ref) ?? [];
  if (!service || !account) throw new Error(`invalid secretRef: ${ref}`);
  return { service, account };
}

/** What `security` exits with when the item does not exist (errSecItemNotFound). */
const NOT_FOUND = 44;

function exitCode(e: unknown): number | null {
  return isRecord(e) && typeof e.code === 'number' ? e.code : null;
}

const unreadable = (e: unknown) => new Error(`the keychain could not be read (${exitCode(e) ?? errText(e)})`);

class KeychainSecrets implements Secrets {
  async get(ref: string) {
    const { service, account } = parseRef(ref);
    try {
      const { stdout } = await run('security', ['find-generic-password', '-s', service, '-a', account, '-w']);
      return stdout.replace(/\n$/, '') || null;
    } catch (e) {
      if (exitCode(e) === NOT_FOUND) return null;
      throw unreadable(e);
    }
  }
  async set(ref: string, value: string) {
    const { service, account } = parseRef(ref);
    if (/["\\\n\s]/.test(value + service + account)) throw new Error('secret contains unsupported characters');
    // the command goes through the stdin of `security -i`, so the secret never appears in the process list
    await new Promise<void>((resolveP, reject) => {
      const p = spawn('security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => {
        err += d;
      });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 && !err.trim() ? resolveP() : reject(new Error(`keychain write failed: ${err.trim() || code}`))));
      p.stdin.end(`add-generic-password -U -s "${service}" -a "${account}" -w "${value}"\n`);
    });
  }
  async delete(ref: string) {
    const { service, account } = parseRef(ref);
    try {
      await run('security', ['delete-generic-password', '-s', service, '-a', account]);
    } catch {}
  }
  async has(ref: string) {
    const { service, account } = parseRef(ref);
    try {
      await run('security', ['find-generic-password', '-s', service, '-a', account]);
      return true;
    } catch (e) {
      if (exitCode(e) === NOT_FOUND) return false;
      throw unreadable(e);
    }
  }
}

/** Mode 600 in the private ezAI home, the way Claude Code keeps its own login on Linux. */
class FileSecrets implements Secrets {
  private file = join(ezaiHome(), 'secrets.json');
  private read(): Record<string, string> {
    return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {};
  }
  private write(d: Record<string, string>) {
    ensureHome();
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  async get(ref: string) {
    return this.read()[ref] ?? null;
  }
  async set(ref: string, v: string) {
    const d = this.read();
    d[ref] = v;
    this.write(d);
  }
  async delete(ref: string) {
    const d = this.read();
    delete d[ref];
    this.write(d);
  }
  async has(ref: string) {
    return ref in this.read();
  }
}

export function createSecrets(): Secrets {
  return process.env.EZAI_SECRETS === 'file' || process.platform !== 'darwin' ? new FileSecrets() : new KeychainSecrets();
}
