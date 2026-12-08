// Drives `claude setup-token` in a pseudo terminal. The token is only returned to the caller; raw output is never logged.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pty from 'node-pty';
import { resolveClaudeBinary } from '../sessions/claude-runtime.ts';

export const TOKEN_RE = /sk-ant-oat\d\d-[A-Za-z0-9_-]{20,}/;
export const CODE_RE = /^[A-Za-z0-9_#-]{8,1024}$/;
const URL_RE = /https:\/\/(?:claude\.com|claude\.ai)\/[^\s"'<>]*oauth\/authorize\?[^\s"'<>]+(?=\s)/;
const FAIL_RE = /OAuth\s*error|Invalid\s*code|status\s*code\s*[45]\d\d/i;
const MAX_OUTPUT = 200_000;

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences start with ESC (0x1b) and OSC ends with BEL (0x07); matching them is the point
const ANSI = { osc: /\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, forward: /\x1b\[(\d*)C/g, csi: /\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, other: /\x1b./g };

export function stripAnsi(s: string): string {
  return s
    .replace(ANSI.osc, '') // OSC (titles, hyperlinks)
    .replace(ANSI.forward, (_, n) => ' '.repeat(Number(n) || 1)) // cursor forward = blank space
    .replace(ANSI.csi, '') // other CSI
    .replace(ANSI.other, '');
}

export class SetupTokenFlow {
  private raw = '';
  private exited = false;
  private proc: pty.IPty;
  private dir: string;
  private listeners = new Set<() => void>();

  constructor(env: Record<string, string>) {
    // own empty config dir, so the login never touches an existing one
    this.dir = mkdtempSync(join(tmpdir(), 'ezai-link-'));
    const full: Record<string, string> = { ...env, CLAUDE_CONFIG_DIR: this.dir, TERM: 'xterm-256color' };
    // no browser: it would silently reuse whichever claude.ai account is signed in there
    if (process.platform !== 'win32') full.BROWSER = '/usr/bin/true';
    const file = resolveClaudeBinary(env.PATH) ?? 'claude';
    try {
      this.proc = pty.spawn(file, ['setup-token'], { cols: 1000, rows: 50, cwd: this.dir, env: full });
    } catch (e) {
      rmSync(this.dir, { recursive: true, force: true });
      throw e;
    }
    this.proc.onData((d) => {
      this.raw = (this.raw + d).slice(-MAX_OUTPUT);
      this.notify();
    });
    this.proc.onExit(() => {
      this.exited = true;
      this.notify();
    });
  }

  private notify(): void {
    for (const l of [...this.listeners]) l();
  }

  /** Resolves with the first non-null result of `check`, re-run on every output chunk. */
  private until<T>(check: () => T | null, timeoutMs: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const done = (fn: () => void) => {
        clearTimeout(timer);
        this.listeners.delete(run);
        fn();
      };
      const run = () => {
        try {
          const r = check();
          if (r !== null) done(() => resolve(r));
          else if (this.exited) done(() => reject(new Error(`claude setup-token stopped before ${what}`)));
        } catch (e) {
          done(() => reject(e as Error));
        }
      };
      const timer = setTimeout(() => done(() => reject(new Error(`timed out waiting for ${what}`))), timeoutMs);
      this.listeners.add(run);
      run();
    });
  }

  url(timeoutMs = 30_000): Promise<string> {
    return this.until(() => URL_RE.exec(stripAnsi(this.raw))?.[0] ?? null, timeoutMs, 'the login link');
  }

  async submit(code: string, timeoutMs = 60_000): Promise<string> {
    if (this.exited) throw new Error('the login has already ended');
    const from = this.raw.length;
    this.proc.write(code);
    await new Promise((r) => setTimeout(r, 250)); // a code and Enter in one chunk is read as pasted text
    this.proc.write('\r');
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return this.until(
      () => {
        const text = stripAnsi(this.raw.slice(from));
        const token = TOKEN_RE.exec(text)?.[0] ?? null;
        if (token) {
          // wait until the process ends (or a moment passes) so the token is complete
          if (this.exited || settled) return token;
          timer ??= setTimeout(() => {
            settled = true;
            this.notify();
          }, 1500);
          return null;
        }
        if (FAIL_RE.test(text)) throw new Error('the code was not accepted');
        return null;
      },
      timeoutMs,
      'the token',
    ).finally(() => clearTimeout(timer));
  }

  close(): void {
    this.listeners.clear();
    if (!this.exited) {
      try {
        this.proc.kill();
      } catch {
        /* already gone */
      }
    }
    rmSync(this.dir, { recursive: true, force: true });
  }
}
