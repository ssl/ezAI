// Stand-ins for signed-in clients. Nothing in daemon/src knows them: the scripted runtime goes in through `startDaemon({ engines })`, the executables through EZAI_CLAUDE_BIN, EZAI_CODEX_BIN, EZAI_AGY_BIN, EZAI_WHISPER_BIN and EZAI_FFMPEG_BIN.
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ControlModel } from '../../src/lib/claude-control.ts';
import type { Engines } from '../../src/sessions/engines.ts';
import { fakeComputer } from './fake-computer.ts';
import { fakeLiveSpeech } from './fake-live-speech.ts';
import { FakeRuntime } from './fake-runtime.ts';

// as Claude Code 2.1.353 lists them to an account it cannot read the served model list for
const FAKE_MODELS: ControlModel[] = [
  {
    value: 'default',
    displayName: 'Default (recommended)',
    description: 'Sonnet 5.5 · Default (fake)',
    resolvedModel: 'claude-sonnet-5-5',
  },
  { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5.5 · Sonnet (fake)', resolvedModel: 'claude-sonnet-5-5' },
  { value: 'opus', displayName: 'Opus', description: 'Opus 5.5 · Opus (fake)', resolvedModel: 'claude-opus-5-5' },
  { value: 'haiku', displayName: 'Haiku', description: 'Haiku 5.5 · Haiku (fake)', resolvedModel: 'claude-haiku-5-5' },
];

const STAND_INS = {
  EZAI_CLAUDE_BIN: 'fake-claude',
  EZAI_CODEX_BIN: 'fake-codex',
  EZAI_AGY_BIN: 'fake-agy',
  EZAI_WHISPER_BIN: 'fake-whisper',
  EZAI_FFMPEG_BIN: 'fake-ffmpeg',
};
const FAKES_PREFIX = 'ezai-fakes-';
let standIns: Record<string, string> | undefined;

/** One executable per client, made once per process: a shell script that runs the stand-in with this Node. */
function standInExecutables(): Record<string, string> {
  if (standIns) return standIns;
  // a session host or daemon child may be killed before it could remove a folder of its own: it uses the one of the test that started it
  const inherited = Object.fromEntries(Object.keys(STAND_INS).map((variable) => [variable, process.env[variable] ?? '']));
  if (Object.values(inherited).every((file) => file.startsWith(join(tmpdir(), FAKES_PREFIX)) && existsSync(file))) {
    standIns = inherited;
    return inherited;
  }
  const dir = mkdtempSync(join(tmpdir(), FAKES_PREFIX));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const made: Record<string, string> = {};
  for (const [variable, name] of Object.entries(STAND_INS)) {
    const file = join(dir, name);
    const script = fileURLToPath(new URL(`./${name}.ts`, import.meta.url));
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(file, 0o755);
    made[variable] = file;
  }
  standIns = made;
  return made;
}

/** Engines that need no account: 'code' sessions run ./fake-runtime.ts and the client executables become stand-ins. With `chat`, 'chat' sessions echo instead of calling Ollama. */
export function fakeEngines(opts: { chat?: boolean } = {}): Partial<Engines> {
  Object.assign(process.env, standInExecutables());
  return {
    claudeCode: () => new FakeRuntime(),
    claudeModels: async () => ({ models: FAKE_MODELS, version: null }),
    claudeMcp: async () => [],
    // never Anthropic's model catalog: the bundled copy is used
    claudeCatalog: 'http://127.0.0.1:9',
    computer: fakeComputer(),
    liveSpeech: fakeLiveSpeech(),
    ...(opts.chat
      ? {
          // a chat has no tools and no usage limit: those markers are plain text here
          chat: () => ({
            run: (input, sink, signal) =>
              new FakeRuntime().run({ ...input, kind: 'chat', prompt: input.prompt.replace(/\[(tool|limit)\]/g, '') }, sink, signal),
          }),
        }
      : {}),
  };
}
