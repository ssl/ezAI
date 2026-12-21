// Files other than pictures sent along with a message: uploaded in chunks, kept by the daemon, read there by the engine.
import { KIB, MIB } from './format.js';

/** Mirror UPLOAD_LIMITS in daemon/src/modules/sessions/uploads.ts. */
export const MAX_FILE = 25 * MIB;
export const MAX_TOTAL = 50 * MIB;
export const MAX_FILES = 10;
const CHUNK = MIB;
/** Mirrors INLINE_MAX in daemon/src/sessions/attachments.ts: the largest text file a chat takes. */
export const INLINE_MAX = 100 * KIB;

/** @param {Blob} blob */
export async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** @param {File} file */
async function isText(file) {
  if (file.size > INLINE_MAX) return false;
  const data = new Uint8Array(await file.arrayBuffer());
  if (data.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {File} file
 * @returns {Promise<Attachment>}
 */
export const toAttachment = async (file) => ({ name: file.name, size: file.size, mediaType: file.type, text: await isText(file), file });

/**
 * A chat has no tools: it gets the text of a small text file, and nothing of any other file.
 * @param {Attachment} a
 * @param {SessionKind} kind
 */
export const takesFile = (a, kind) => kind !== 'chat' || a.text;

/**
 * @param {Client} client
 * @param {File} file
 * @returns {Promise<string>} the upload's id
 */
async function uploadOne(client, file) {
  /** @type {string | undefined} */
  let id;
  let offset = 0;
  do {
    const data = await toBase64(file.slice(offset, offset + CHUNK));
    const r = await client.request(
      'sessions.upload',
      id ? { id, offset, data } : { name: file.name, size: file.size, mediaType: file.type, data },
    );
    id = r.id;
    offset = r.received;
  } while (offset < file.size);
  return id;
}

/**
 * Uploads what is not uploaded yet.
 * @param {Client} client
 * @param {Attachment[]} list
 * @returns {Promise<Attachment[]>}
 */
export async function uploadAll(client, list) {
  const out = [];
  for (const a of list) out.push(a.id || !a.file ? a : { ...a, id: await uploadOne(client, a.file) });
  return out;
}
