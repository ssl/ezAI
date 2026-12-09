// Whose process listens on the daemon's port: the CLI and the desktop app send the token only to one of the same OS user,
// since another account can take the port while the daemon is down. Shared with the daemon (which checks local model servers
// the same way), so no Electron here.
const { execFile } = require('node:child_process');
const { readFile } = require('node:fs/promises');

/** @typedef {{ address: string, port: number, uid: number }} Listener */
/** @typedef {'mine' | 'none' | 'foreign'} Owner */

const WILDCARDS = new Set(['0.0.0.0', '::']);
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

/**
 * Canonical text of an address, so `::1`, `[::1]` and `0:0:0:0:0:0:0:1` compare equal.
 * @param {string} address
 */
function canonical(address) {
  const bare = address.replace(/^\[|\]$/g, '');
  if (bare === '*') return '0.0.0.0';
  if (!bare.includes(':')) return bare;
  const host = URL.parse(`http://[${bare}]/`)?.hostname.slice(1, -1) ?? bare;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const word = (/** @type {string} */ h) => parseInt(h, 16);
  const [hi, lo] = [word(mapped[1] ?? '0'), word(mapped[2] ?? '0')];
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

/**
 * The address in /proc/net/tcp{,6}: 32-bit words in host byte order (little-endian on every Linux ezAI runs on).
 * @param {string} hex
 */
function procAddress(hex) {
  /** @type {number[]} */
  const bytes = [];
  for (let w = 0; w < hex.length; w += 8) for (let b = 6; b >= 0; b -= 2) bytes.push(parseInt(hex.slice(w + b, w + b + 2), 16));
  if (bytes.length === 4) return bytes.join('.');
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push((((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0)).toString(16));
  return canonical(groups.join(':'));
}

/**
 * Listening sockets in the text of /proc/net/tcp or /proc/net/tcp6.
 * @param {string} text
 * @returns {Listener[]}
 */
function procListeners(text) {
  return text
    .split('\n')
    .slice(1)
    .flatMap((line) => {
      const f = line.trim().split(/\s+/);
      const [hex, port] = (f[1] ?? '').split(':');
      // 0A is TCP_LISTEN
      if (f[3] !== '0A' || !hex || !port) return [];
      return [{ address: procAddress(hex), port: parseInt(port, 16), uid: Number(f[7]) }];
    });
}

/**
 * Listening sockets in the output of `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpun`.
 * @param {string} text
 * @returns {Listener[]}
 */
function lsofListeners(text) {
  /** @type {Listener[]} */
  const out = [];
  let uid = -1;
  for (const line of text.split('\n')) {
    if (line.startsWith('u')) uid = Number(line.slice(1));
    else if (line.startsWith('p')) uid = -1;
    else if (line.startsWith('n')) {
      const at = line.lastIndexOf(':');
      out.push({ address: canonical(line.slice(1, at)), port: Number(line.slice(at + 1)), uid });
    }
  }
  return out;
}

/**
 * Whose the sockets are that a connection to one of `addresses` on `port` could reach. A specific address wins over a wildcard,
 * so both count. Where only one's own sockets are visible (lsof on macOS without root), `foreign` shows up as `none`.
 * @param {Listener[]} listeners
 * @param {string[]} addresses
 * @param {number} port
 * @param {number} uid
 * @param {number[]} [trusted] other uids that count as one's own
 * @returns {Owner}
 */
function ownerOf(listeners, addresses, port, uid, trusted = []) {
  const wanted = new Set(addresses.map(canonical));
  const reached = listeners.filter((l) => l.port === port && (wanted.has(l.address) || WILDCARDS.has(l.address)));
  if (!reached.length) return 'none';
  return reached.every((l) => l.uid === uid || trusted.includes(l.uid)) ? 'mine' : 'foreign';
}

/**
 * The addresses a connection to `hostname` can reach: `localhost` tries both, and a wildcard as a destination means this machine.
 * @param {string} hostname
 */
function addressesOf(hostname) {
  if (hostname === 'localhost') return ['127.0.0.1', '::1'];
  const c = canonical(hostname);
  if (c === '0.0.0.0') return ['127.0.0.1'];
  if (c === '::') return ['::1'];
  return [hostname];
}

/**
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function run(file, args) {
  return new Promise((resolve, reject) =>
    execFile(file, args, { timeout: 5000 }, (err, stdout) => {
      // lsof exits 1 when it finds nothing
      if (err && !(typeof err.code === 'number' && err.code === 1 && !stdout)) reject(err);
      else resolve(stdout);
    }),
  );
}

/**
 * Who listens where `url` points. Null on a system where ezAI cannot tell (neither macOS nor Linux).
 * @param {string} url
 * @param {{ platform?: string, uid?: number, trusted?: number[], read?: (file: string) => Promise<string>, lsof?: (args: string[]) => Promise<string> }} [io]
 * @returns {Promise<Owner | null>}
 */
async function listenerOwner(url, io = {}) {
  const u = new URL(url);
  const port = Number(u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80));
  const addresses = addressesOf(u.hostname);
  const platform = io.platform ?? process.platform;
  const uid = io.uid ?? process.getuid?.() ?? -1;
  /** @type {Listener[]} */
  let listeners;
  if (platform === 'linux') {
    const read = io.read ?? ((/** @type {string} */ f) => readFile(f, 'utf8'));
    const texts = await Promise.all(['/proc/net/tcp', '/proc/net/tcp6'].map((f) => read(f).catch(() => '')));
    listeners = texts.flatMap(procListeners);
  } else if (platform === 'darwin') {
    const lsof = io.lsof ?? ((/** @type {string[]} */ args) => run('lsof', args));
    listeners = lsofListeners(await lsof(['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpun']));
  } else return null;
  return ownerOf(listeners, addresses, port, uid, io.trusted);
}

/**
 * Why the token is not sent to `url`, or null when it may be.
 * @param {string} url
 * @param {Parameters<typeof listenerOwner>[1]} [io]
 */
async function tokenRefusal(url, io) {
  // only a loopback address is surely on this machine
  if (!LOOPBACK.has(new URL(url).hostname)) return null;
  let owner;
  try {
    owner = await listenerOwner(url, io);
  } catch (e) {
    return `Could not check who listens on ${new URL(url).host} (${e instanceof Error ? e.message : String(e)}), so the token was not sent.`;
  }
  if (owner === 'foreign') return `The process listening on ${new URL(url).host} belongs to another user, so the token was not sent.`;
  if (owner === 'none') return `No ezAI daemon of yours listens on ${new URL(url).host}, so the token was not sent.`;
  return null;
}

module.exports = { canonical, procListeners, lsofListeners, ownerOf, listenerOwner, tokenRefusal };
