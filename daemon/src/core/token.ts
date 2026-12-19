import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, type FSWatcher, readFileSync, renameSync, unwatchFile, watch, watchFile, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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

/**
 * Replaces the main token, and the key of the session tools' tokens with it. The key goes first: a daemon notices the
 * rotation by the token file and closes the connections of the old tokens, which must then not get back in with the old key.
 * Signed-in devices go with it too (modules/devices.ts `tokenEpoch`).
 */
export function rotateMainToken(): string {
  writeToolKey(join(ensureHome(), TOOL_KEY_FILE));
  const t = generateToken();
  writeToken(t);
  return t;
}

/** What device tokens are tied to: a hash of the main token, so rotating it ends them, also while no daemon runs. */
export function tokenEpoch(main: string): string {
  return createHash('sha256').update(`epoch:${main}`).digest('hex').slice(0, 16);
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

/**
 * Calls `onChange` soon after the token file is replaced (a rotation renames a new file over it) or edited by hand, so a
 * running daemon closes the old token's connections right away, whichever port the rotating CLI looked at. fs.watch on
 * the folder, since a watch on the file itself would follow the old file; a stat poll catches what fs.watch misses.
 */
export function watchMainToken(onChange: () => void, pollMs = 2000): () => void {
  const file = tokenFile();
  let timer: NodeJS.Timeout | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(onChange, 50);
  };
  let watcher: FSWatcher | null = null;
  try {
    watcher = watch(dirname(file), { persistent: false }, (_event, name) => {
      if (!name || name === basename(file)) changed();
    });
    watcher.on('error', () => {});
  } catch {
    /* the poll alone */
  }
  watchFile(file, { interval: pollMs, persistent: false }, changed);
  return () => {
    clearTimeout(timer);
    watcher?.close();
    unwatchFile(file, changed);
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

const TOOL_KEY_FILE = 'tool-token.key';
const TOOL_KEY_BYTES = 32;

function writeToolKey(file: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, randomBytes(TOOL_KEY_BYTES).toString('base64url'), { mode: 0o600 });
  renameSync(tmp, file);
}

/** The key in the file, or null when there is none or it is too short to sign with (an empty key would make tokens forgeable). */
function readToolKey(file: string): Buffer | null {
  try {
    const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64url');
    return key.length >= TOOL_KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

/**
 * The key that signs the tokens of the session tools, created on first call. A file of its own: these tokens are derived
 * from it, never from the main token, and they hold after a daemon restart, for a session host that outlived it.
 * `ezai token --rotate` replaces it.
 */
export function toolTokenKey(): Buffer {
  const file = join(ensureHome(), TOOL_KEY_FILE);
  const key = readToolKey(file);
  if (key) return key;
  writeToolKey(file);
  const made = readToolKey(file);
  if (!made) throw new Error(`could not write ${file}`);
  return made;
}

/** Read again at every use, like `mainTokenSource`, so a rotated key holds in a running daemon: old tokens are refused, a new turn gets a new one. */
export function toolKeySource(): () => Buffer {
  const file = join(ensureHome(), TOOL_KEY_FILE);
  let key = toolTokenKey();
  return () => {
    key = readToolKey(file) ?? key;
    return key;
  };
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
  if (!m?.[1] || !m[2] || key.length < TOOL_KEY_BYTES) return null;
  return tokenEquals(m[2], toolMac(key, m[1])) ? m[1] : null;
}
