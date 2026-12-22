// A recogniser that hears a script instead of audio: every half second of PCM adds the next word of the current sentence,
// `finalize` ends that sentence and moves on to the next. Tests read what it was started with and how much it was fed.
import type { LiveSpeech, LiveSpeechEvent, LiveSpeechStream } from '../../src/lib/live-speech.ts';

export const FAKE_LIVE_SENTENCES = ['hello from the microphone', 'tell zaax to run the tests'];
const BYTES_PER_WORD = 16_000;

export interface FakeLiveSpeech extends LiveSpeech {
  /** The sentences spoken in turn, over all streams; a test replaces them. */
  sentences: string[];
  starts: string[];
  streams: Array<{ locale: string; bytes: number; finalized: number; closed: boolean; end(error?: string): void }>;
  /** The next start fails with this. */
  failNext: string | null;
}

export function fakeLiveSpeech(): FakeLiveSpeech {
  let spoken = 0;
  const fake: FakeLiveSpeech = {
    sentences: [...FAKE_LIVE_SENTENCES],
    starts: [],
    streams: [],
    failNext: null,
    async start(locale: string, on: (e: LiveSpeechEvent) => void): Promise<LiveSpeechStream> {
      fake.starts.push(locale);
      if (fake.failNext) {
        const why = fake.failNext;
        fake.failNext = null;
        throw new Error(why);
      }
      let heard = 0;
      let said = 0;
      const words = () => (fake.sentences[spoken % fake.sentences.length] ?? '').split(' ');
      const state = {
        locale,
        bytes: 0,
        finalized: 0,
        closed: false,
        end: (error?: string) => {
          if (state.closed) return;
          state.closed = true;
          on({ type: 'end', ...(error ? { error } : {}) });
        },
      };
      fake.streams.push(state);
      return {
        write(pcm) {
          if (state.closed) return;
          state.bytes += pcm.length;
          heard += pcm.length;
          const now = Math.min(words().length, Math.floor(heard / BYTES_PER_WORD));
          if (now > said) {
            said = now;
            on({ type: 'text', text: words().slice(0, said).join(' '), final: false });
          }
        },
        finalize() {
          if (state.closed) return;
          state.finalized++;
          if (said) {
            on({ type: 'text', text: words().join(' '), final: true });
            spoken++;
          }
          heard = 0;
          said = 0;
          on({ type: 'flushed' });
        },
        close: () => state.end(),
      };
    },
  };
  return fake;
}
