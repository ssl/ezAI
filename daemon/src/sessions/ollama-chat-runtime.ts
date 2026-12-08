import { randomUUID } from 'node:crypto';
import type { ChatMessage, Ollama } from '../lib/ollama.ts';
import type { Runtime, TurnInput, TurnSink } from './runtime.ts';

/** Direct Ollama chat (kind 'chat'): full message history with its images, no tools. */
export class OllamaChatRuntime implements Runtime {
  private ollama: () => Ollama;
  constructor(ollama: () => Ollama) {
    this.ollama = ollama;
  }

  async run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    const messages: ChatMessage[] = input.memory ? [{ role: 'system', content: input.memory }] : [];
    for (const m of input.history) {
      let text = '';
      const images: string[] = [];
      for (const p of m.parts) {
        if (p.type === 'text') text += p.text;
        else if (p.type === 'image') images.push(p.data);
      }
      if ((text || images.length) && (m.role === 'user' || m.role === 'assistant' || m.role === 'system'))
        messages.push({ role: m.role, content: text, ...(images.length ? { images } : {}) });
    }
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
}
