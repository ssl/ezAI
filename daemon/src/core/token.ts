import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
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
