// How the daemon reaches Claude Code, its model catalog, Ollama, API providers, skills.sh, GitHub, the Ollama registry, this computer's hardware, the side browser's Chrome, the whisper.cpp models, the image models on Hugging Face, the screen, mouse and keyboard of computer use and live dictation; `startDaemon({ engines })` replaces parts of it for tests. Codex and ACP start an executable chosen in lib/providers.ts.

import type { ModelHardware } from '../../../protocol/index.ts';
import type { ApiTarget } from '../lib/api-presets.ts';
import { type ControlMcp, type ControlModels, controlMcp, controlModels } from '../lib/claude-control.ts';
import { CLAUDE_CATALOG_URL } from '../lib/claude-models.ts';
import type { ComputerDriver } from '../lib/computer/driver.ts';
import { computerDriverFor } from '../lib/computer/mac.ts';
import { HF_URL } from '../lib/huggingface.ts';
import type { EngineBuild } from '../lib/image-engine.ts';
import { IMAGE_FAMILIES, type ImageFamily } from '../lib/image-models.ts';
import { type LiveSpeech, liveSpeechFor } from '../lib/live-speech.ts';
import { cachedHardware, MODEL_REGISTRY } from '../lib/model-store.ts';
import type { Ollama } from '../lib/ollama.ts';
import { SKILL_HUB_URLS, type SkillHubUrls } from '../lib/skill-hub.ts';
import { WHISPER_MODEL_URL, WHISPER_MODELS, type WhisperModelFile } from '../lib/whisper.ts';
import { ApiChatRuntime } from './api-chat-runtime.ts';
import { ClaudeRuntime } from './claude-runtime.ts';
import { OllamaChatRuntime } from './ollama-chat-runtime.ts';
import type { Runtime } from './runtime.ts';

export interface Engines {
  /** The caller owns the runtime (closeAll). */
  claudeCode(): Runtime;
  /** A runtime for 'chat' sessions: the conversation goes straight to Ollama. */
  chat(ollama: () => Ollama): Runtime;
  /** A runtime for 'chat' sessions of api profiles: the conversation goes straight to the provider. */
  apiChat(target: (profileId: string, model: string) => Promise<ApiTarget>): Runtime;
  /** The models a Claude profile can use, read from Claude Code without spending tokens. */
  claudeModels(env: () => Promise<Record<string, string>>): Promise<ControlModels>;
  /** The model catalog Anthropic publishes for Claude Code; tests point it at a stand-in. */
  claudeCatalog: string;
  claudeMcp(env: () => Promise<Record<string, string>>): Promise<ControlMcp[]>;
  /** Where skills.sh and GitHub are; tests point them at a local stand-in. */
  skillHub: SkillHubUrls;
  /** The Ollama registry the model store checks its tags at. */
  modelRegistry: string;
  /** What this computer can run models in (memory, GPU, disk); tests give a made-up machine. */
  hardware(): Promise<ModelHardware>;
  /** The Chrome the side browser launches headless: the installed one ('chrome'), Playwright's own Chromium when there is none. Tests pick Playwright's full Chromium ('chromium'), never the machine's Chrome. */
  browserChannel: string;
  /** Where the whisper.cpp models are downloaded from, and the size and hash each must have; tests serve small stand-ins. */
  whisper: { url: string; models: readonly WhisperModelFile[] };
  /** The image models, where Hugging Face is, and the engine's download (absent: the one for this computer; null: none). Tests serve small stand-ins. */
  images: { hub: string; families: readonly ImageFamily[]; build?: EngineBuild | null };
  /** Mouse, keyboard and screen of this computer for computer use; null where it is not supported (anything but macOS). Tests give a fake. */
  computer: ComputerDriver | null;
  /** Live dictation on this computer; null where it is not supported (anything before macOS 26). Tests give a fake. */
  liveSpeech: LiveSpeech | null;
}

export const defaultEngines: Engines = {
  claudeCode: () => new ClaudeRuntime(),
  chat: (ollama) => new OllamaChatRuntime(ollama),
  apiChat: (target) => new ApiChatRuntime(target),
  claudeModels: controlModels,
  claudeMcp: controlMcp,
  claudeCatalog: CLAUDE_CATALOG_URL,
  skillHub: SKILL_HUB_URLS,
  modelRegistry: MODEL_REGISTRY,
  hardware: cachedHardware(),
  browserChannel: 'chrome',
  whisper: { url: WHISPER_MODEL_URL, models: WHISPER_MODELS },
  images: { hub: HF_URL, families: IMAGE_FAMILIES },
  computer: computerDriverFor(),
  liveSpeech: liveSpeechFor(),
};
