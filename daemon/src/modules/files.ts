import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { FileEntry, OpResults } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Module } from '../core/app.ts';
import { ProtoErr } from '../core/app.ts';
import { expandHome, resolvedRoots } from '../core/config.ts';
import { isRecord } from '../lib/guards.ts';
import { isWithin } from '../lib/paths.ts';
import { locateRelative } from '../sessions/workspace.ts';

const MAX_READ = 5 * 1024 * 1024;
const MAX_WRITE = 25 * 1024 * 1024;
const TRASH_DIR = '.ezai-trash';
/** A NUL byte in this much of the start of a file makes it binary. */
const SNIFF = 8192;

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.csv': 'text/csv',
  '.sh': 'text/x-shellscript',
  '.py': 'text/x-python',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};
const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']);
const mimeFor = (name: string, binary = false) => MIME[extname(name).toLowerCase()] ?? (binary ? 'application/octet-stream' : 'text/plain');

type FileKind = OpResults['files.resolve']['kind'];
/** What the web app does with a file: edit it (text), show it (html, image, pdf), or only describe it (binary). */
const kindOf = (name: string, head: Buffer): FileKind => {
  const mime = mimeFor(name);
  if (mime === 'text/html') return 'html';
  if (IMAGE_MIME.has(mime)) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  return head.includes(0) ? 'binary' : 'text';
};

const errno = (e: unknown): string | undefined => (isRecord(e) && typeof e.code === 'string' ? e.code : undefined);
const canWrite = (real: string) =>
  access(real, constants.W_OK).then(
    () => true,
    () => false,
  );
const fsErr = (e: unknown, what: string): never => {
  if (e instanceof ProtoErr) throw e;
  const c = errno(e);
  if (c === 'ENOENT') throw new ProtoErr('not_found', `${what}: not found`);
  if (c === 'EEXIST' || c === 'ENOTEMPTY') throw new ProtoErr('conflict', `${what}: already exists`);
  if (c === 'EACCES' || c === 'EPERM') throw new ProtoErr('forbidden', `${what}: permission denied`);
  if (c === 'ENOTDIR' || c === 'EISDIR') throw new ProtoErr('bad_request', `${what}: wrong type (${c})`);
  if (c === 'ENAMETOOLONG') throw new ProtoErr('bad_request', `${what}: name too long`);
  // only the code: the text Node gives with it names the real paths behind the roots
  throw new ProtoErr('internal', `${what}: ${c ?? 'failed'}`);
};

export interface PreviewService {
  /** The real file behind a preview URL, or null when the token is unknown or expired, or the path is not covered by it. */
  read(token: string, rel: string): Promise<{ real: string; mime: string; size: number } | null>;
}

/** A preview URL stops working this long after its last use. */
export const PREVIEW_IDLE_MS = 60 * 60 * 1000;
/** And this long after it was made, used or not. */
export const PREVIEW_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PREVIEW_MAX_OPEN = 200;
/**
 * What a page may load from below its own folder: styles, scripts, pictures, fonts and media, the files a site keeps in
 * css/, js/ or img/. Data and source (json, yaml, txt, md, keys, ...) in subfolders stay out; the page's own folder is served whole.
 */
const PAGE_ASSETS = new Set(
  '.html .htm .css .js .mjs .png .jpg .jpeg .gif .webp .avif .svg .ico .bmp .woff .woff2 .ttf .otf .mp3 .mp4 .webm .ogg .wav .m4a'.split(
    ' ',
  ),
);

interface Preview {
  file: string;
  /** The folder whose files the token also serves (a page loads its assets from there); null: the file only. */
  dir: string | null;
  made: number;
  used: number;
}

/**
 * A token is a capability anyone holding the URL can use without signing in (only from this machine, core/server.ts), so
 * it covers only the file, or for a page its folder minus hidden files plus the page assets below it, and only for a while.
 */
export function createPreviews(follow: (path: string) => Promise<{ real: string }>, now: () => number = Date.now) {
  const open = new Map<string, Preview>();
  const expired = (p: Preview) => now() - p.used >= PREVIEW_IDLE_MS || now() - p.made >= PREVIEW_MAX_AGE_MS;
  const hidden = (dir: string, real: string) =>
    relative(dir, real)
      .split(sep)
      .some((part) => part.startsWith('.'));
  return {
    open(real: string): string {
      for (const [token, p] of open) if (expired(p)) open.delete(token);
      // the oldest goes first: a Map keeps insertion order
      for (const token of open.keys()) {
        if (open.size < PREVIEW_MAX_OPEN) break;
        open.delete(token);
      }
      const token = randomBytes(12).toString('hex');
      open.set(token, { file: real, dir: mimeFor(real) === 'text/html' ? dirname(real) : null, made: now(), used: now() });
      return token;
    },
    async read(token: string, rel: string): Promise<{ real: string; mime: string; size: number } | null> {
      const p = open.get(token);
      if (!p) return null;
      if (expired(p)) {
        open.delete(token);
        return null;
      }
      try {
        const root = dirname(p.file);
        const abs = resolve(root, rel.replace(/^\/+/, ''));
        if (!isWithin(root, abs)) return null;
        const { real } = await follow(abs);
        const covered = (dir: string) =>
          isWithin(dir, real) && !hidden(dir, real) && (dirname(real) === dir || PAGE_ASSETS.has(extname(real).toLowerCase()));
        if (real !== p.file && (!p.dir || !covered(p.dir))) return null;
        const st = await stat(real);
        if (!st.isFile()) return null;
        p.used = now();
        return { real, mime: mimeFor(real), size: st.size };
      } catch {
        return null;
      }
    },
  };
}

function createFilesGuard(app: App) {
  const roots = async (): Promise<string[]> => {
    const out: string[] = [];
    for (const r of resolvedRoots(app.config)) {
      try {
        out.push(await realpath(r));
      } catch {
        /* missing root: skip */
      }
    }
    return out;
  };
  /** realpath of the deepest existing ancestor + the not-yet-existing remainder (no symlinks possible in the remainder). */
  const realish = async (abs: string): Promise<string> => {
    let cur = abs;
    const rest: string[] = [];
    for (;;) {
      try {
        return join(await realpath(cur), ...rest.reverse());
      } catch (e) {
        if (errno(e) !== 'ENOENT' && errno(e) !== 'ENOTDIR') throw e;
        const up = dirname(cur);
        if (up === cur) throw new ProtoErr('not_found', 'path not found');
        rest.push(basename(cur));
        cur = up;
      }
    }
  };
  const norm = (p: string): string => {
    if (typeof p !== 'string' || p.includes('\0')) throw new ProtoErr('bad_request', 'invalid path');
    const e = expandHome(p);
    if (!isAbsolute(e)) throw new ProtoErr('bad_request', 'path must be absolute or start with ~');
    return resolve(e);
  };
  const rootOf = async (real: string): Promise<string> => {
    const r = (await roots()).find((x) => isWithin(x, real));
    if (!r) throw new ProtoErr('forbidden', 'path is outside the allowed roots');
    return r;
  };
  return {
    roots,
    /** Follows symlinks: the final real path must be inside a root. */
    async follow(p: string): Promise<{ abs: string; real: string; root: string }> {
      const abs = norm(p);
      try {
        const real = await realish(abs);
        return { abs, real, root: await rootOf(real) };
      } catch (e) {
        return fsErr(e, p);
      }
    },
    /** Does not follow a final symlink (for rename/delete of links): parent is realpath'd, name kept. */
    async nofollow(p: string): Promise<{ abs: string; real: string; root: string }> {
      const abs = norm(p);
      try {
        const real = join(await realish(dirname(abs)), basename(abs));
        const root = await rootOf(real);
        if (real === root) throw new ProtoErr('forbidden', 'cannot modify a root itself');
        return { abs, real, root };
      } catch (e) {
        return fsErr(e, p);
      }
    },
  };
}

async function toEntry(abs: string, real: string, guard: ReturnType<typeof createFilesGuard>): Promise<FileEntry & { isDir?: boolean }> {
  const st = await lstat(real);
  const type: FileEntry['type'] = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : 'file';
  const e: FileEntry & { isDir?: boolean } = { name: basename(abs), path: abs, type, size: st.size, mtime: st.mtime.toISOString() };
  if (type === 'symlink') {
    try {
      const tgt = await guard.follow(real);
      e.isDir = (await stat(tgt.real)).isDirectory();
    } catch {
      e.isDir = false;
    }
  }
  return e;
}

export const filesModule: Module = {
  name: 'files',
  init(app: App) {
    const guard = createFilesGuard(app);
    const P = (extra: Record<string, ReturnType<typeof S.str>> = {}) => S.obj({ path: S.str({ minLength: 1 }), ...extra });

    app.op('files.roots', { scope: 'files', handler: () => guard.roots() });

    // preview: open a file in the side browser
    const previews = createPreviews(guard.follow);
    app.services.preview = { read: previews.read };
    /** The real file a path from a chat points at; a relative one is searched in the session folder, then around the roots. */
    const locate = async (p: { path: string; cwd?: string }): Promise<string> => {
      try {
        let path = p.path;
        if (!isAbsolute(expandHome(path))) {
          // relative, as Claude writes it
          const found = await locateRelative(path, await guard.roots(), p.cwd ? expandHome(p.cwd) : null);
          if (!found) throw new ProtoErr('not_found', `${p.path}: not found`);
          path = found;
        }
        const { real } = await guard.follow(path);
        if (!(await stat(real)).isFile()) throw new ProtoErr('bad_request', 'path is not a file');
        return real;
      } catch (e) {
        return fsErr(e, p.path);
      }
    };
    app.op('files.preview', {
      scope: 'files',
      params: P({ cwd: S.optStr() }),
      async handler(p: { path: string; cwd?: string }, { client }) {
        if (client.remote) throw new ProtoErr('forbidden', 'previews open only on this computer');
        const real = await locate(p);
        return { url: `/preview/${previews.open(real)}/${encodeURIComponent(basename(real))}` };
      },
    });
    app.op('files.resolve', {
      scope: 'files',
      params: P({ cwd: S.optStr() }),
      async handler(p: { path: string; cwd?: string }): Promise<OpResults['files.resolve']> {
        const real = await locate(p);
        try {
          const st = await stat(real);
          const fh = await open(real, 'r');
          try {
            const head = Buffer.alloc(Math.min(st.size, SNIFF));
            const { bytesRead } = await fh.read(head, 0, head.length, 0);
            return { path: real, kind: kindOf(real, head.subarray(0, bytesRead)), size: st.size, mtime: st.mtime.toISOString() };
          } finally {
            await fh.close();
          }
        } catch (e) {
          return fsErr(e, p.path);
        }
      },
    });

    app.op('files.list', {
      scope: 'files',
      params: S.obj({ path: S.str({ minLength: 1 }), showHidden: S.optBool() }),
      async handler(p: { path: string; showHidden?: boolean }) {
        const { abs, real } = await guard.follow(p.path);
        try {
          const names = await readdir(real);
          const out: (FileEntry & { isDir?: boolean })[] = [];
          for (const n of names) {
            if (!p.showHidden && n.startsWith('.')) continue;
            try {
              out.push(await toEntry(join(abs, n), join(real, n), guard));
            } catch {
              /* vanished */
            }
          }
          const isD = (e: FileEntry & { isDir?: boolean }) => e.type === 'dir' || e.isDir === true;
          return out.sort(
            (a, b) => Number(isD(b)) - Number(isD(a)) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
          );
        } catch (e) {
          return fsErr(e, p.path);
        }
      },
    });

    app.op('files.stat', {
      scope: 'files',
      params: P(),
      async handler(p: { path: string }) {
        const { abs, real } = await guard.follow(p.path);
        try {
          return await toEntry(abs, real, guard);
        } catch (e) {
          return fsErr(e, p.path);
        }
      },
    });

    app.op('files.read', {
      scope: 'files',
      params: P(),
      async handler(p: { path: string }) {
        const { abs, real } = await guard.follow(p.path);
        try {
          const st = await stat(real);
          if (st.isDirectory()) throw new ProtoErr('bad_request', 'path is a directory');
          const size = st.size;
          const fh = await open(real, 'r');
          let buf: Buffer;
          try {
            buf = Buffer.alloc(Math.min(size, MAX_READ));
            const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
            buf = buf.subarray(0, bytesRead);
          } finally {
            await fh.close();
          }
          const truncated = size > MAX_READ;
          // what the editor needs besides the text: the version it read, and whether saving can work at all
          const meta = { mtime: st.mtime.toISOString(), writable: await canWrite(real) };
          const binary = buf.subarray(0, SNIFF).includes(0);
          const imgMime = mimeFor(abs);
          if (IMAGE_MIME.has(imgMime)) {
            if (truncated) return { encoding: 'base64', size, mime: imgMime, truncated, ...meta };
            return { content: buf.toString('base64'), encoding: 'base64', size, mime: imgMime, truncated, ...meta };
          }
          if (binary) return { encoding: 'base64', size, mime: mimeFor(abs, true), truncated, ...meta };
          return { content: buf.toString('utf8'), encoding: 'utf8', size, mime: mimeFor(abs), truncated, ...meta };
        } catch (e) {
          return fsErr(e, p.path);
        }
      },
    });

    app.op('files.write', {
      scope: 'files',
      params: S.obj({
        path: S.str({ minLength: 1 }),
        content: S.str(),
        encoding: S.optStr({ enum: ['utf8', 'base64'] }),
        expectedMtime: S.optStr(),
      }),
      audit: (p: { path: string; content: string }) => `write ${p.path} (${p.content.length} chars)`,
      async handler(p: { path: string; content: string; encoding?: 'utf8' | 'base64'; expectedMtime?: string }) {
        const { real } = await guard.follow(p.path);
        const data = Buffer.from(p.content, p.encoding === 'base64' ? 'base64' : 'utf8');
        if (data.length > MAX_WRITE) throw new ProtoErr('bad_request', 'content too large');
        // an editor passes the mtime it read: someone else (often Claude) may have changed the file since
        const changedOnDisk = () => new ProtoErr('conflict', 'the file changed on disk since it was read');
        const tmp = join(dirname(real), `.${basename(real)}.ezai-tmp-${randomBytes(4).toString('hex')}`);
        try {
          let mode: number | undefined;
          try {
            const st = await stat(real);
            if (st.isDirectory()) throw new ProtoErr('bad_request', 'path is a directory');
            mode = st.mode & 0o7777;
            if (p.expectedMtime !== undefined && st.mtime.toISOString() !== p.expectedMtime) throw changedOnDisk();
          } catch (e) {
            if (errno(e) !== 'ENOENT') throw e;
            if (p.expectedMtime !== undefined) throw changedOnDisk(); // the file the editor read is gone
          }
          await mkdir(dirname(real), { recursive: true }); // real is inside a root, so are the parents created here
          await writeFile(tmp, data, { mode: 0o644 });
          // the rename replaces the file, so an existing one keeps its permissions (a script stays executable) only if the copy gets them
          if (mode !== undefined) await chmod(tmp, mode);
          await rename(tmp, real);
          return { size: data.length, mtime: (await stat(real)).mtime.toISOString() };
        } catch (e) {
          await rm(tmp, { force: true }).catch(() => {});
          return fsErr(e, p.path);
        }
      },
    });

    app.op('files.mkdir', {
      scope: 'files',
      params: P(),
      audit: (p: { path: string }) => `mkdir ${p.path}`,
      async handler(p: { path: string }) {
        const { real } = await guard.follow(p.path);
        try {
          await mkdir(real, { recursive: true });
          return {};
        } catch (e) {
          return fsErr(e, p.path);
        }
      },
    });

    app.op('files.rename', {
      scope: 'files',
      params: S.obj({ from: S.str({ minLength: 1 }), to: S.str({ minLength: 1 }) }),
      audit: (p: { from: string; to: string }) => `rename ${p.from} -> ${p.to}`,
      async handler(p: { from: string; to: string }) {
        const src = await guard.nofollow(p.from);
        const dst = await guard.nofollow(p.to);
        // each step names the path it is about: what is wrong with the target is not said of the source
        try {
          await lstat(src.real);
        } catch (e) {
          return fsErr(e, p.from);
        }
        try {
          try {
            await lstat(dst.real);
            throw new ProtoErr('conflict', 'target already exists');
          } catch (e) {
            if (errno(e) !== 'ENOENT') throw e;
          }
          await mkdir(dirname(dst.real), { recursive: true });
        } catch (e) {
          return fsErr(e, p.to);
        }
        try {
          await rename(src.real, dst.real);
          return {};
        } catch (e) {
          return fsErr(e, `${p.from} -> ${p.to}`);
        }
      },
    });

    // delete moves into <root>/.ezai-trash/<timestamp>-<name>, never a permanent delete
    app.op('files.delete', {
      scope: 'files',
      params: P(),
      audit: (p: { path: string }) => `trash ${p.path}`,
      async handler(p: { path: string }) {
        const { real, root } = await guard.nofollow(p.path);
        try {
          await lstat(real);
          const dir = join(root, TRASH_DIR);
          await mkdir(dir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          let dest = join(dir, `${stamp}-${basename(real)}`);
          try {
            await lstat(dest);
            dest += `-${randomBytes(2).toString('hex')}`;
          } catch {
            /* free */
          }
          await rename(real, dest);
          return { trashedTo: dest };
        } catch (e) {
          return fsErr(e, p.path);
        }
      },
    });
  },
};
