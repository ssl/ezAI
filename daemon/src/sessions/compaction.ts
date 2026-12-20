// Compacting the chats ezAI runs itself (API, Ollama): they send the whole history every turn, so ezAI asks the model for a
// summary, stores it in a system message, and from then on sends that summary in place of everything before it. Claude Code
// and Codex keep their own conversation and compact it themselves.
import type { SessionMessage } from '../../../protocol/index.ts';
import { compactCommand } from './runtime.ts';

/** Rough, on the safe side: about 3.5 characters a token for prose and code alike. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

/** The last summary in `history` and the messages after it; `/compact` prompts are left out, they are no part of the talk. */
export function sinceCompaction(history: SessionMessage[]): { summary: string | null; messages: SessionMessage[] } {
  let summary: string | null = null;
  let from = 0;
  history.forEach((m, i) => {
    const part = m.role === 'system' ? m.parts.find((p) => p.type === 'compaction') : undefined;
    if (part?.type === 'compaction' && part.summary) {
      summary = part.summary;
      from = i + 1;
    }
  });
  const messages = history.slice(from).filter((m) => !(m.role === 'user' && isCompactPrompt(m)));
  return { summary, messages };
}

function isCompactPrompt(m: SessionMessage): boolean {
  const text = m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
  return compactCommand(text) !== null && !m.parts.some((p) => p.type === 'image' || p.type === 'file');
}

/** The first user turn of a compacted conversation. */
export function summaryTurn(summary: string): string {
  return `This conversation was compacted to save context. A summary of everything before this point:\n\n${summary}`;
}

export const SUMMARY_SYSTEM = 'You write the summaries that let a long conversation go on without its earlier messages.';

/** The last user turn of the request that asks for the summary. */
export function summaryRequest(instructions: string): string {
  return [
    'Summarize the conversation above so that it can continue from your summary alone, without the messages themselves.',
    'Keep what matters to go on: what the user wants and asked for, decisions and why they were made, facts, names, numbers,',
    'code, commands and file names that came up, what was tried and how it turned out, open questions, and what was about to',
    'happen next, including the latest request if it is still open. Leave out pleasantries and repetition.',
    'Write in the language of the conversation, as compact notes under short headings. Reply with the summary only.',
    ...(instructions ? ['', `The user asked to focus on: ${instructions}`] : []),
  ].join('\n');
}

/**
 * The turns a summary request can carry: when they would not fit in `budget` tokens, the oldest are dropped (the previous
 * summary, which comes first, last of all), so the request itself does not overflow the window it is meant to relieve.
 */
export function fitTurns<T>(turns: T[], size: (t: T) => number, budget: number | undefined): T[] {
  if (budget === undefined) return turns;
  let total = turns.reduce((n, t) => n + size(t), 0);
  const out = [...turns];
  // the first turn (the earlier summary or the opening request) goes only when nothing else is left to drop
  while (total > budget && out.length > 2) total -= size(out.splice(1, 1)[0] as T);
  return out;
}
