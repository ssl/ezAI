import { randomUUID } from 'node:crypto';
import type { SessionMessage } from '../../../protocol/index.ts';
import { ProtoErr } from '../core/app.ts';
import type { ChatMessage, Ollama } from '../lib/ollama.ts';
import { estimateTokens, SUMMARY_SYSTEM, sinceCompaction, summaryRequest, summaryTurn } from './compaction.ts';
import { compactCommand, type Runtime, type TurnInput, type TurnSink } from './runtime.ts';

/** The history as Ollama takes it, from the last summary on. */
function ollamaMessages(history: SessionMessage[]): ChatMessage[] {
  const { summary, messages: rest } = sinceCompaction(history);
  const messages: ChatMessage[] = summary ? [{ role: 'user', content: summaryTurn(summary) }] : [];
  for (const m of rest) {
    let text = '';
    const images: string[] = [];
    for (const p of m.parts) {
      if (p.type === 'text') text += p.text;
      else if (p.type === 'image') images.push(p.data);
    }
    if ((text || images.length) && (m.role === 'user' || m.role === 'assistant' || m.role === 'system'))
      messages.push({ role: m.role, content: text, ...(images.length ? { images } : {}) });
  }
  return messages;
}

/**
 * Direct Ollama chat (kind 'chat'): full message history with its images, no tools. It compacts only when asked: Ollama does
 * not say how much context its server gives a model, so ezAI cannot tell when it runs full.
 */
export class OllamaChatRuntime implements Runtime {
  private ollama: () => Ollama;
  constructor(ollama: () => Ollama) {
    this.ollama = ollama;
  }

  async run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    const command = compactCommand(input.prompt);
    if (command) {
      await this.compact(input, sink, signal, command.instructions);
      return;
    }
    const messages: ChatMessage[] = input.memory ? [{ role: 'system', content: input.memory }] : [];
    messages.push(...ollamaMessages(input.history));
    const id = randomUUID();
    let acc = '',
      inTok = 0,
      outTok = 0;
    try {
      for await (const c of this.ollama().chat(input.model, messages, signal)) {
        if (c.text) {
          acc += c.text;
          sink.delta(id, 'text', c.text);
        }
        if (c.done) {
          inTok = c.promptTokens ?? 0;
          outTok = c.outputTokens ?? 0;
        }
      }
    } catch (e) {
      if (!signal.aborted) throw e;
    }
    // stopped: what was shown is kept, so the history matches the screen
    if (signal.aborted) {
      if (acc) sink.message([{ type: 'text', text: acc }], input.model, id);
      return;
    }
    sink.message([{ type: 'text', text: acc }], input.model, id);
    sink.usage({ inputTokens: inTok, outputTokens: outTok, cacheReadTokens: 0, cacheWriteTokens: 0 });
  }

  private async compact(input: TurnInput, sink: TurnSink, signal: AbortSignal, instructions: string): Promise<void> {
    const messages = ollamaMessages(input.history).filter((m) => m.role !== 'system');
    if (!messages.length) throw new ProtoErr('bad_request', 'there is nothing to compact yet');
    const tokensBefore = messages.reduce((n, m) => n + estimateTokens(m.content), 0);
    sink.compacting?.();
    let summary = '',
      inTok = 0,
      outTok = 0;
    try {
      const ask: ChatMessage[] = [
        { role: 'system', content: SUMMARY_SYSTEM },
        ...messages,
        { role: 'user', content: summaryRequest(instructions) },
      ];
      for await (const c of this.ollama().chat(input.model, ask, signal)) {
        summary += c.text;
        if (c.done) {
          inTok = c.promptTokens ?? 0;
          outTok = c.outputTokens ?? 0;
        }
      }
    } catch (e) {
      if (!signal.aborted) throw e;
    }
    if (signal.aborted) return;
    summary = summary.trim();
    if (!summary) throw new ProtoErr('unavailable', 'the model returned no summary to compact the conversation with');
    sink.usage({ inputTokens: inTok, outputTokens: outTok, cacheReadTokens: 0, cacheWriteTokens: 0 });
    sink.compacted?.({ auto: false, summary, tokensBefore });
  }
}
