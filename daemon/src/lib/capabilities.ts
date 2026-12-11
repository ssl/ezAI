// Which session kinds a profile and model can run. Unknown facts count as yes, so a model added by hand still works.
import { type KindAvailability, MIN_CODE_CONTEXT, type SessionKind } from '../../../protocol/index.ts';
import type { ProfileConfig } from '../core/config.ts';
import { presetOf } from './api-presets.ts';

export interface ModelFacts {
  tools?: boolean;
  contextWindow?: number;
  images?: boolean;
  /** Ollama's capability list ('tools', 'vision', …). */
  capabilities?: string[];
}

type Kinds = Record<SessionKind, KindAvailability>;

function agentCode(model: ModelFacts | null, images: boolean): KindAvailability {
  if (model?.tools === false) return { ok: false, reason: 'no_tools', images };
  if (model?.contextWindow !== undefined && model.contextWindow < MIN_CODE_CONTEXT) return { ok: false, reason: 'context_small', images };
  return { ok: true, images };
}

/** Codex dropped `wire_api = "chat"` (early 2026), so a provider that only speaks Chat Completions has no code engine. */
function codexWire(p: Pick<ProfileConfig, 'preset' | 'wireApi'>): boolean {
  return (p.wireApi ?? presetOf(p.preset ?? 'custom').wireApi ?? 'responses') === 'responses';
}

export function kindsOf(
  p: Pick<ProfileConfig, 'type' | 'preset' | 'codeProtocol' | 'wireApi' | 'images' | 'code'>,
  model: ModelFacts | null,
): Kinds {
  switch (p.type) {
    case 'claude':
      return { chat: { ok: true, images: true }, code: { ok: true, images: true } };
    case 'chatgpt':
    case 'google':
      return { chat: { ok: false, reason: 'no_chat_client', images: false }, code: { ok: true, images: false } };
    case 'ollama': {
      const images = model?.capabilities ? model.capabilities.includes('vision') : true;
      return { chat: { ok: true, images }, code: agentCode(model, images) };
    }
    case 'api': {
      // the user's word first: a local server often says nothing about images, or the wrong thing
      const images = p.images ?? model?.images ?? presetOf(p.preset ?? 'custom').images;
      const chat = { ok: true, images };
      if (p.code === false) return { chat, code: { ok: false, reason: 'no_code_api', images: false } };
      if (p.codeProtocol === 'anthropic') return { chat, code: agentCode(model, images) };
      // Codex takes no images
      return { chat, code: codexWire(p) ? agentCode(model, false) : { ok: false, reason: 'no_code_client', images: false } };
    }
  }
}
