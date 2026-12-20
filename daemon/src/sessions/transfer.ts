import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SessionMessage } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';

/** The slug dir under <configDir>/projects is whatever the SDK used. */
export function findTranscript(configDir: string, sdkId: string): { dir: string; slug: string; file: string } | null {
  const root = join(configDir, 'projects');
  if (!existsSync(root)) return null;
  for (const slug of readdirSync(root)) {
    const file = join(root, slug, `${sdkId}.jsonl`);
    if (existsSync(file)) return { dir: join(root, slug), slug, file };
  }
  return null;
}

export function copyTranscript(fromDir: string, toDir: string, sdkId: string): void {
  if (fromDir === toDir) return;
  // the id comes from the engine and becomes a file name in both folders
  if (basename(sdkId) !== sdkId || sdkId.startsWith('.')) throw new ProtoErr('bad_request', 'the session id is not a file name');
  const src = findTranscript(fromDir, sdkId);
  if (!src) throw new ProtoErr('not_found', `transcript for sdk session ${sdkId} not found in ${fromDir}`);
  const destDir = join(toDir, 'projects', src.slug);
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  copyFileSync(src.file, join(destDir, `${sdkId}.jsonl`));
}

export function messageText(m: SessionMessage): string {
  const out: string[] = [];
  for (const p of m.parts) {
    if (p.type === 'text') out.push(p.text);
    else if (p.type === 'image') out.push('[image]');
    else if (p.type === 'file') out.push(`[file ${p.path}]`);
    else if (p.type === 'tool_use') out.push(`[tool ${p.name}: ${JSON.stringify(p.input).slice(0, 300)}]`);
    else if (p.type === 'tool_result') out.push(`[result${p.isError ? ' (error)' : ''}: ${p.content.slice(0, 300)}]`);
  }
  return out.join('\n');
}

export function transcriptText(messages: SessionMessage[], maxChars = 60_000): string {
  const lines = messages.map((m) => `${m.role.toUpperCase()}: ${messageText(m)}`);
  let text = lines.join('\n\n');
  if (text.length > maxChars) text = `[...earlier messages omitted...]\n${text.slice(text.length - maxChars)}`;
  return text;
}

/** For an engine that cannot resume the conversation itself: the earlier transcript goes in front of the new message. */
export function primePrompt(history: SessionMessage[], prompt: string): string {
  const earlier = history.slice(0, history.map((m) => m.role).lastIndexOf('user'));
  if (!earlier.some((m) => m.role === 'assistant')) return prompt;
  return `This continues an earlier conversation. Transcript so far:\n\n${transcriptText(earlier)}\n\nContinue from there. New message:\n\n${prompt}`;
}

/** Without image data and the rest of long tool results, which `primePrompt` never reads: small enough to hand to another process. */
export function primeHistory(history: SessionMessage[]): SessionMessage[] {
  return history.map((m) => ({
    ...m,
    parts: m.parts.map((p) =>
      p.type === 'image' ? { ...p, data: '' } : p.type === 'tool_result' ? { ...p, content: p.content.slice(0, 300) } : p,
    ),
  }));
}

export const HANDOVER_INSTRUCTIONS =
  'Write a handover document so another AI assistant can continue this work. Use these markdown sections: ' +
  '"Goal", "State of play", "Decisions", "Open items", "Relevant files". Be concise and concrete. Output only the document.\n\nTranscript:\n\n';

/** The handover document when the writer produced none: put together from the transcript, without a model. */
export function fallbackHandover(title: string, messages: SessionMessage[]): string {
  const users = messages.filter((m) => m.role === 'user').map(messageText);
  const last =
    messages
      .filter((m) => m.role === 'assistant')
      .map(messageText)
      .pop() ?? '';
  return [
    `# Handover: ${title}`,
    '',
    '## Goal',
    users[0] ?? '(none)',
    '',
    '## State of play',
    `${messages.length} messages exchanged. Last assistant reply: ${last.slice(0, 200)}`,
    '',
    '## Decisions',
    '(none recorded)',
    '',
    '## Open items',
    users.length > 1
      ? users
          .slice(1)
          .map((u) => `- ${u.slice(0, 120)}`)
          .join('\n')
      : '(none)',
    '',
    '## Relevant files',
    '(none)',
  ].join('\n');
}
