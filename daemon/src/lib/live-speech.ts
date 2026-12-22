// Live dictation on this computer: audio goes in as it is spoken, the words come back while the sentence is still being
// said. The real one is Apple's DictationTranscriber (macOS 26 and later) in a helper process per stream; tests inject a
// fake through `startDaemon({ engines })`.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { release } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ezaiHome } from '../core/config.ts';
import { errText } from './errors.ts';
import { LIVE_SPEECH_SWIFT } from './live-speech-source.ts';
import { ensureSwiftBinary } from './swift-build.ts';

export type LiveSpeechEvent =
  /** The words of the sentence being spoken (`final` false, replaced by the next one), or a finished sentence. */
  | { type: 'text'; text: string; final: boolean }
  /** Everything heard before the last `finalize` is final now. */
  | { type: 'flushed' }
  | { type: 'end'; error?: string };

export interface LiveSpeechStream {
  /** 16 kHz mono Int16 PCM, little endian. */
  write(pcm: Buffer): void;
  /** Ends the sentence being spoken without waiting for a pause. */
  finalize(): void;
  close(): void;
}

export interface LiveSpeech {
  /** Resolves once the recogniser listens; `on` gets every event after that, and one `end` when the stream is over. */
  start(locale: string, on: (e: LiveSpeechEvent) => void): Promise<LiveSpeechStream>;
}

/** The first start may download the language's model. */
const READY_TIMEOUT_MS = 180_000;
const CLOSE_GRACE_MS = 3000;

/** Darwin 25 is macOS 26, the first with DictationTranscriber. */
export function liveSpeechFor(platform = process.platform, darwin = release()): LiveSpeech | null {
  return platform === 'darwin' && Number(darwin.split('.')[0]) >= 25 ? macLiveSpeech() : null;
}

export interface MacLiveSpeechOptions {
  /** A helper binary to use as is, skipping the build. */
  path?: string;
  home?: string;
}

export function macLiveSpeech(opts: MacLiveSpeechOptions = {}): LiveSpeech {
  const helper = () =>
    opts.path
      ? Promise.resolve(opts.path)
      : ensureSwiftBinary({ dir: join(opts.home ?? ezaiHome(), 'voice'), prefix: 'live', source: LIVE_SPEECH_SWIFT }).catch((e) => {
          throw new Error(
            `swiftc failed to build the live dictation helper. Install the command line tools with \`xcode-select --install\` and try again.\n${errText(e)}`,
          );
        });
  return {
    async start(locale, on) {
      const child = spawn(await helper(), ['--locale', locale], { stdio: ['pipe', 'pipe', 'pipe'] });
      return attach(child, on);
    },
  };
}

function attach(child: ChildProcessWithoutNullStreams, on: (e: LiveSpeechEvent) => void): Promise<LiveSpeechStream> {
  return new Promise((resolve, reject) => {
    let ready = false;
    let over = false;
    let failure: string | undefined;
    let stderr = '';
    const end = (error?: string) => {
      if (over) return;
      over = true;
      clearTimeout(late);
      if (ready) on({ type: 'end', ...(error ? { error } : {}) });
      else reject(new Error(error ?? 'the live dictation helper ended before it listened'));
    };
    const stream: LiveSpeechStream = {
      write: (pcm) => {
        if (!over && child.stdin.writable) child.stdin.write(pcm);
      },
      finalize: () => {
        if (!over) child.kill('SIGUSR1');
      },
      close: () => {
        if (over) return;
        child.stdin.end();
        setTimeout(() => child.kill('SIGKILL'), CLOSE_GRACE_MS).unref();
      },
    };
    const late = setTimeout(() => {
      failure = 'the live dictation helper did not start in time';
      child.kill('SIGKILL');
    }, READY_TIMEOUT_MS);
    child.stdin.on('error', () => {});
    child.stderr.on('data', (d) => {
      stderr = (stderr + String(d)).slice(-2000);
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let e: { type?: unknown; text?: unknown; message?: unknown };
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      if (e.type === 'ready') {
        ready = true;
        clearTimeout(late);
        resolve(stream);
      } else if ((e.type === 'volatile' || e.type === 'final') && typeof e.text === 'string')
        on({ type: 'text', text: e.text, final: e.type === 'final' });
      else if (e.type === 'flushed') on({ type: 'flushed' });
      else if (e.type === 'error' && typeof e.message === 'string') failure = e.message;
    });
    child.on('error', (e) => end(errText(e)));
    child.on('close', (code) => end(failure ?? (code ? stderr.trim().split('\n')[0] || `exit code ${code}` : undefined)));
  });
}
