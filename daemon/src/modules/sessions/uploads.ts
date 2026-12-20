// Files sent along with a message: uploaded in chunks to a staging folder, moved into the session's own folder under the
// ezAI home once the message is sent, and removed with the session.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { SessionKind, UploadState } from '../../../../protocol/index.ts';
import { ProtoErr } from '../../core/app.ts';
import { type FilePart, INLINE_MAX, isInlineText } from '../../sessions/attachments.ts';

const MB = 1024 * 1024;
export const UPLOAD_LIMITS = {
  file: 25 * MB,
  message: 50 * MB,
  files: 10,
  chunk: MB,
  /** What all uploads not yet sent may take together; the oldest make room. */
  staged: 256 * MB,
} as const;
/** An upload no message took within this time is dropped. */
const STAGED_TTL_MS = 24 * 60 * 60_000;
const STAGING = '.staging';

interface Staged {
  id: string;
  name: string;
  size: number;
  mediaType: string;
  received: number;
  path: string;
  at: number;
}

export interface UploadParams {
  id?: string;
  name?: string;
  size?: number;
  mediaType?: string;
  offset?: number;
  data: string;
}

/** The file name without folders, control characters or leading dots, at most 120 characters with its extension. */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  let n = base
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/^[.\s]+/, '')
    .trim();
  if (n.length > 120) {
    const ext = extname(n).slice(0, 20);
    n = n.slice(0, 120 - ext.length).trimEnd() + ext;
  }
  return n || 'file';
}

/** `name`, or `name (2)`, `name (3)`, ... when that is taken in `dir`. */
function freeName(dir: string, name: string): string {
  if (!existsSync(join(dir, name))) return name;
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 2; ; i++) {
    const next = `${stem} (${i})${ext}`;
    if (!existsSync(join(dir, next))) return next;
  }
}

const MEDIA_TYPE = /^[\w.+-]{1,60}\/[\w.+-]{1,60}$/;
const tooLarge = (what: string, bytes: number) => new ProtoErr('bad_request', `${what} is larger than ${bytes / MB} MB`);

export class Uploads {
  readonly root: string;
  private staging: string;
  private staged = new Map<string, Staged>();

  /** What was staged before this daemon started is gone from memory, so it goes from disk too. */
  constructor(root: string) {
    this.root = root;
    this.staging = join(root, STAGING);
    rmSync(this.staging, { recursive: true, force: true });
  }

  /** The folder of a session's files. */
  dirOf(sid: string): string {
    return join(this.root, sid);
  }

  /** Starts an upload (no `id`) or adds the next chunk at `offset`. */
  upload(p: UploadParams): UploadState {
    const chunk = Buffer.from(p.data, 'base64');
    if (chunk.length > UPLOAD_LIMITS.chunk) throw tooLarge('a chunk', UPLOAD_LIMITS.chunk);
    let u: Staged;
    if (p.id === undefined) {
      if (p.name === undefined || p.size === undefined) throw new ProtoErr('bad_request', 'a new upload needs name and size');
      if (p.offset) throw new ProtoErr('bad_request', 'a new upload starts at offset 0');
      if (p.size > UPLOAD_LIMITS.file) throw tooLarge(p.name, UPLOAD_LIMITS.file);
      this.makeRoom(p.size);
      mkdirSync(this.staging, { recursive: true, mode: 0o700 });
      const id = randomBytes(12).toString('hex');
      u = {
        id,
        name: safeName(p.name),
        size: p.size,
        mediaType: p.mediaType && MEDIA_TYPE.test(p.mediaType) ? p.mediaType : 'application/octet-stream',
        received: 0,
        path: join(this.staging, id),
        at: Date.now(),
      };
      writeFileSync(u.path, '', { mode: 0o600 });
      this.staged.set(id, u);
    } else {
      const found = this.staged.get(p.id);
      if (!found) throw new ProtoErr('not_found', `unknown upload ${p.id}`);
      if (p.offset !== found.received) throw new ProtoErr('conflict', `the next chunk starts at ${found.received}`);
      u = found;
    }
    if (u.received + chunk.length > u.size) {
      this.drop(u);
      throw new ProtoErr('bad_request', `${u.name} is larger than the size given`);
    }
    appendFileSync(u.path, chunk);
    u.received += chunk.length;
    u.at = Date.now();
    return { id: u.id, received: u.received };
  }

  /** The finished uploads a message names, if a session of `kind` can take them all. Nothing moves yet. */
  check(ids: string[], kind: SessionKind): Staged[] {
    if (ids.length > UPLOAD_LIMITS.files) throw new ProtoErr('bad_request', `a message takes at most ${UPLOAD_LIMITS.files} files`);
    if (new Set(ids).size !== ids.length) throw new ProtoErr('bad_request', 'an upload is named twice');
    const list = ids.map((id) => {
      const u = this.staged.get(id);
      if (!u) throw new ProtoErr('not_found', `unknown upload ${id}`);
      if (u.received !== u.size) throw new ProtoErr('bad_request', `${u.name} is not fully uploaded`);
      return u;
    });
    if (list.reduce((n, u) => n + u.size, 0) > UPLOAD_LIMITS.message) throw tooLarge('the files of a message', UPLOAD_LIMITS.message);
    if (kind === 'chat')
      for (const u of list)
        if (u.size > INLINE_MAX || !isInlineText(readFileSync(u.path)))
          throw new ProtoErr('bad_request', `a chat takes text files of at most ${INLINE_MAX / 1024} KB: ${u.name}`);
    return list;
  }

  /** Moves checked uploads into the session's folder; `undo` puts them back, for a message that did not go out after all. */
  move(sid: string, list: Staged[]): { parts: FilePart[]; undo(): void } {
    const moved: Array<{ u: Staged; dest: string }> = [];
    const undo = () => {
      for (const { u, dest } of moved.splice(0)) {
        try {
          renameSync(dest, u.path);
          this.staged.set(u.id, u);
        } catch {}
      }
    };
    if (!list.length) return { parts: [], undo };
    const dir = this.dirOf(sid);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const parts: FilePart[] = [];
    try {
      for (const u of list) {
        const name = freeName(dir, u.name);
        const dest = join(dir, name);
        renameSync(u.path, dest);
        this.staged.delete(u.id);
        moved.push({ u, dest });
        parts.push({ type: 'file', name, path: dest, size: u.size, mediaType: u.mediaType });
      }
    } catch (e) {
      undo();
      throw e;
    }
    return { parts, undo };
  }

  remove(sid: string): void {
    rmSync(this.dirOf(sid), { recursive: true, force: true });
  }

  private drop(u: Staged): void {
    this.staged.delete(u.id);
    rmSync(u.path, { force: true });
  }

  /** Drops what expired, then the oldest uploads until `size` more fits. */
  private makeRoom(size: number): void {
    const now = Date.now();
    for (const u of [...this.staged.values()]) if (now - u.at > STAGED_TTL_MS) this.drop(u);
    let total = [...this.staged.values()].reduce((n, u) => n + u.size, 0);
    for (const u of [...this.staged.values()].sort((a, b) => a.at - b.at)) {
      if (total + size <= UPLOAD_LIMITS.staged) break;
      this.drop(u);
      total -= u.size;
    }
  }
}
