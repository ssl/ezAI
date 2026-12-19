import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureHome, ezaiHome } from './config.ts';

const tokenFile = () => join(ezaiHome(), 'token');

function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Writes through a new file: it is created with mode 600 (a mode given to an existing file is ignored), and a reader never sees half a token. */
function writeToken(token: string): void {
  const file = join(ensureHome(), 'token');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Main (admin) token; created on first call. */
export function mainToken(): string {
  ensureHome();
  if (!existsSync(tokenFile())) writeToken(generateToken());
  // a token file from an older version or put there by hand
  else chmodSync(tokenFile(), 0o600);
  return readFileSync(tokenFile(), 'utf8').trim();
}

/** Replaces the main token. A running daemon follows the file (`mainTokenSource`), so the old token stops working there too. */
export function rotateMainToken(): string {
  const t = generateToken();
  writeToken(t);
  return t;
}

/** Read from the token file again at every sign-in, so a rotation takes effect without a restart. The file is fixed at start, since tests run several daemons in one process. */
export function mainTokenSource(): () => string {
  const file = tokenFile();
  let token = mainToken();
  return () => {
    try {
      // unreadable or empty: keep the token that was valid, instead of none or an empty one
      token = readFileSync(file, 'utf8').trim() || token;
    } catch {
      /* keep the last one */
    }
    return token;
  };
}

/** Constant-time comparison (hash both sides to equal length first). */
export function tokenEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function hashToken(t: string): string {
  return createHash('sha256').update(t).digest('hex');
}

/**
 * The key that signs the tokens of the session tools, created on first call. A file of its own: these tokens are derived
 * from it, never from the main token, and they hold after a daemon restart, for a session host that outlived it.
 */
export function toolTokenKey(): Buffer {
  const file = join(ensureHome(), 'tool-token.key');
  if (!existsSync(file)) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, randomBytes(32).toString('base64url'), { mode: 0o600 });
    renameSync(tmp, file);
  }
  return Buffer.from(readFileSync(file, 'utf8').trim(), 'base64url');
}

const TOOL_TOKEN = /^ezt_([0-9a-f-]{36})_([\w-]{43})$/;
const toolMac = (key: Buffer, sid: string) => createHmac('sha256', key).update(`session-tools:${sid}`).digest('base64url');

/** The token the session tools of session `sid` sign in with: good for that session and the session-tools scope only. */
export function toolToken(key: Buffer, sid: string): string {
  return `ezt_${sid}_${toolMac(key, sid)}`;
}

/** The session a token of the session tools belongs to; null for any other text. */
export function toolTokenSession(key: Buffer, token: string): string | null {
  const m = TOOL_TOKEN.exec(token);
  if (!m?.[1] || !m[2]) return null;
  return tokenEquals(m[2], toolMac(key, m[1])) ? m[1] : null;
}
