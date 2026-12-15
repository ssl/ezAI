// Where a Claude Code session resumes once the conversation is taken back to an earlier user message (`sessions.undoTo`).
import { readFileSync } from 'node:fs';
import { ProtoErr } from '../core/app.ts';
import { findTranscript } from './transfer.ts';

/** The fields of a transcript line this reads. */
interface Entry {
  type?: string;
  uuid: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  /** Set on a prompt Claude Code made itself, such as the report of a background task (`task-notification`). */
  origin?: { kind?: string };
  message?: { content?: unknown };
  attachment?: { type?: string };
}

/** `at`: the last chain entry before the prompt, null when the prompt began the transcript. `dropsTurn`: set when one turn goes. */
export interface ForkPlan {
  at: string | null;
  dropsTurn: string | null;
}

const refuse = (reason: string, message: string) => new ProtoErr('conflict', message, { reason });

/** Lines Claude Code writes as the user for itself: command echoes and output, the mark of an interrupted turn. */
const OWN_TEXT = /^(<command-|<local-command-|\[Request interrupted)/;

/** A user entry that is a prompt, and not a tool result or one Claude Code wrote itself. */
function isPrompt(e: Entry): boolean {
  if (e.type !== 'user' || e.isMeta || e.isCompactSummary) return false;
  const c = e.message?.content;
  if (typeof c === 'string') return !OWN_TEXT.test(c);
  if (!Array.isArray(c)) return false;
  const blocks = c.filter((b): b is { type: string; text?: unknown } => !!b && typeof b === 'object' && 'type' in b);
  return blocks.some((b) => b.type === 'image' || (b.type === 'text' && !OWN_TEXT.test(String(b.text ?? ''))));
}

const queued = (e: Entry) => e.type === 'attachment' && e.attachment?.type === 'queued_command';

function readChain(file: string): Entry[] {
  const out: Entry[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e: unknown = JSON.parse(line);
      if (!e || typeof e !== 'object' || !('uuid' in e) || typeof e.uuid !== 'string') continue;
      const entry = e as Entry;
      if (!entry.isSidechain && ['user', 'assistant', 'system', 'attachment'].includes(String(entry.type))) out.push(entry);
    } catch {
      /* a line cut off while it was written */
    }
  }
  return out;
}

/**
 * Reads the transcript of `sdkId` and plans a fork that drops user message `prompt` and everything after it. The dropped
 * range is the chain from the newest entry back to `prompt`: every prompt in it must be one of `known` (the user messages ezAI
 * drops), so nothing goes that the user never saw. Claude Code checks this itself (`resumeDropsTurn`) only for a single turn.
 */
export function planFork(configDir: string, sdkId: string, prompt: string, known: ReadonlySet<string>): ForkPlan {
  const found = findTranscript(configDir, sdkId);
  if (!found) throw refuse('no_transcript', 'Claude Code has no transcript of this session');
  const entries = readChain(found.file);
  const byId = new Map(entries.map((e) => [e.uuid, e]));
  const target = byId.get(prompt);
  if (!target || !isPrompt(target)) throw refuse('not_in_transcript', 'Claude Code has no record of this message');
  const dropped: Entry[] = [];
  let e = entries.at(-1);
  for (let n = 0; e && n <= entries.length; n++) {
    dropped.push(e);
    if (e === target) break;
    e = e.parentUuid ? byId.get(e.parentUuid) : undefined;
  }
  if (dropped.at(-1) !== target) throw refuse('not_on_chain', 'the conversation was compacted or branched after this message');
  const prompts = dropped.filter(isPrompt);
  // a turn Claude Code started itself shows in the chat only as its reply, so it goes with the rest
  if ([...prompts.filter((x) => !x.origin), ...dropped.filter(queued)].some((x) => !known.has(x.uuid)))
    throw refuse('unknown_turn', 'Claude Code has messages after this one that are not in this chat');
  return { at: target.parentUuid ?? null, dropsTurn: prompts.length === 1 ? prompt : null };
}
