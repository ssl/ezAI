// The files of the web app as they go to a browser that may be far away. There is no build step, so the page is some hundred
// small files: under an address with the version in it they are kept by the browser for good, all asked for at once, and
// compressed. Without that a phone starts from nothing every time, one import after the other.
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, gzip, constants as zlib } from 'node:zlib';

const VERSIONED = /^\/v\/([0-9a-f]{12})(\/.+)$/;
const TEXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.map']);
const FRESH_MS = 1000;
const IMPORT = /(?:^|[\n;])\s*(?:import|export)\s(?:[^'";]*?\sfrom\s*)?'([^']+)'/g;

export interface Page {
  html: string;
  version: string;
}

interface Built {
  at: number;
  version: string;
  source: string;
  html: string;
}
interface Packed {
  body: Buffer;
  encoding: string | null;
}

export interface WebFiles {
  /** index.html; for a browser elsewhere with every file of the app under an address of this version, and all its modules asked for at once. */
  page(remote: boolean, recent?: boolean): Promise<Page>;
  /** The path without its version, and whether that is the current one: only then may a browser keep the answer. */
  resolve(path: string): Promise<{ path: string; current: boolean }>;
  /** The file, compressed when the browser takes that and it helps. */
  body(file: string, stamp: string, accepts: string): Promise<Packed>;
  text(text: string, accepts: string): Promise<Packed>;
}

/** `vendor` maps the names under /vendor/ to files; `served` says which paths of `root` a browser may have. */
export function createWebFiles(root: string, vendor: Record<string, string>, served: (path: string) => boolean): WebFiles {
  let last: Built | null = null;
  const packed = new Map<string, { stamp: string; body: Promise<Buffer> }>();

  async function build(): Promise<Built> {
    const names = (await readdir(root, { recursive: true })).filter(served).sort();
    const sources: [name: string, file: string][] = [...names.map((n): [string, string] => [n.split(sep).join('/'), join(root, n)])];
    for (const [name, file] of Object.entries(vendor)) sources.push([`vendor/${name}`, file]);
    const hash = createHash('sha256');
    const known = new Set<string>();
    for (const [name, file] of sources) {
      const st = await stat(file).catch(() => null);
      if (!st?.isFile()) continue;
      known.add(name);
      hash.update(`${name}\0${st.size}\0${st.mtimeMs}\0`);
    }
    const version = hash.digest('hex').slice(0, 12);
    const base = `/v/${version}/`;
    const source = await readFile(join(root, 'index.html'), 'utf8');
    const modules = known.has('app.js') && source.includes('src="app.js"') ? await imports('app.js', known) : [];
    const html = source
      .replace(/((?:href|src)=")(styles\/|app\.js")/g, `$1${base}$2`)
      .replaceAll('"/vendor/', `"${base}vendor/`)
      .replace('</head>', `${modules.map((m) => `<link rel="modulepreload" href="${base}${m}">`).join('')}</head>`);
    last = { at: Date.now(), version, source, html };
    return last;
  }

  /** Every module the page needs to start; what a view loads later by itself (`import()`) is not among them. */
  async function imports(first: string, known: Set<string>): Promise<string[]> {
    const found = new Set([first]);
    for (const name of found) {
      const text = await readFile(join(root, name), 'utf8');
      for (const [, from = ''] of text.matchAll(IMPORT)) {
        if (!from.startsWith('.')) continue;
        const target = new URL(from, `http://x/${name}`).pathname.slice(1);
        if (known.has(target)) found.add(target);
      }
    }
    return [...found];
  }

  let building: Promise<Built> | null = null;
  /** As the files are now, or with `recent` as they were at most a second ago. */
  const built = (recent: boolean): Promise<Built> => {
    const now = Date.now();
    if (building) return building;
    if (recent && last && now - last.at < FRESH_MS) return Promise.resolve(last);
    building = build()
      // an update replaces the files one by one: until it is done the page of before stands
      .catch((e) => {
        if (last) return last;
        throw e;
      })
      .finally(() => {
        building = null;
      });
    return building;
  };

  return {
    async page(remote, recent = false) {
      const { html, source, version } = await built(recent);
      return { html: remote ? html : source, version };
    },
    async resolve(path) {
      const [, version, rest] = VERSIONED.exec(path) ?? [];
      return rest ? { path: rest, current: version === (await built(true)).version } : { path, current: false };
    },
    async body(file, stamp, accepts) {
      const plain = await readFile(file);
      return TEXT.has(extname(file)) ? pack(relative(root, file), stamp, plain, accepts) : { body: plain, encoding: null };
    },
    text: (text, accepts) => pack('', text, Buffer.from(text), accepts),
  };

  async function pack(name: string, stamp: string, plain: Buffer, accepts: string): Promise<Packed> {
    const encoding = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : null;
    if (!encoding || plain.length < 1000) return { body: plain, encoding: null };
    const key = `${encoding}|${name}`;
    let made = packed.get(key);
    if (made?.stamp !== stamp) {
      made = { stamp, body: compress(plain, encoding) };
      packed.set(key, made);
    }
    return { body: await made.body, encoding };
  }
}

const compress = (body: Buffer, encoding: 'br' | 'gzip'): Promise<Buffer> =>
  encoding === 'br'
    ? promisify(brotliCompress)(body, { params: { [zlib.BROTLI_PARAM_QUALITY]: 6 } })
    : (promisify(gzip)(body) as Promise<Buffer>);
