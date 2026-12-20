// How the files a user sent along reach an engine: an agent gets their paths and reads them with its own tools; a chat has
// no tools, so it gets the content of a small text file in the message.
import { readFileSync } from 'node:fs';
import type { MessagePart, SessionKind, SessionMessage } from '../../../protocol/index.ts';

export type FilePart = Extract<MessagePart, { type: 'file' }>;

/** The largest file whose text a chat gets. */
export const INLINE_MAX = 100 * 1024;

/** UTF-8 text without NUL bytes, no larger than a chat takes. */
export function isInlineText(data: Buffer): boolean {
  if (data.length > INLINE_MAX || data.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

function inlined(f: FilePart): string {
  let data: Buffer | null = null;
  try {
    data = readFileSync(f.path);
  } catch {}
  if (!data || !isInlineText(data)) return `[${f.name}: not available]`;
  return `<file name="${f.name}">\n${data.toString('utf8')}\n</file>`;
}

/** What the engine gets of a user message: the typed text, then its files. */
export function withFiles(text: string, files: FilePart[], kind: SessionKind): string {
  if (!files.length) return text;
  const block = kind === 'chat' ? files.map(inlined).join('\n\n') : `Attached files:\n${files.map((f) => `- ${f.path}`).join('\n')}`;
  return text ? `${text}\n\n${block}` : block;
}

/** The history with the files of each message turned into its text, as `withFiles` gives them. */
export function filesAsText(history: SessionMessage[], kind: SessionKind): SessionMessage[] {
  return history.map((m) => {
    const files = m.parts.filter((p): p is FilePart => p.type === 'file');
    if (!files.length) return m;
    const text = m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    const rest = m.parts.filter((p) => p.type !== 'file' && p.type !== 'text');
    return { ...m, parts: [...rest, { type: 'text', text: withFiles(text, files, kind) }] };
  });
}
