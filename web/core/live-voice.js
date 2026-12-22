// Live dictation on the host (voice.liveStart): the microphone goes to the daemon while you speak and the words come back
// as they are heard. Only speech is sent: a pause ends the sentence and the stream waits, unfed, for the next one.

import { micConstraints } from './voice.js';

export { canStream } from './voice.js';

const FRAME_MS = 100;
/** Frames kept from before speech was noticed, so the first word is whole. */
const PRE_ROLL = 4;
/** Louder than this is never background, however noisy the room. */
const FLOOR = 0.012;
/** Speech is this many times louder than what the room sounded like before it. */
const OVER_NOISE = 2.6;
/** Sound with no words in it after this long was not speech. */
const NO_WORDS_MS = 4000;
const MAX_UTTERANCE_MS = 60_000;
/** After `voice.liveFinish`, how long the last words may still take. */
const FLUSH_TIMEOUT_MS = 3000;
/** A final sentence may come a moment after the stream said it was flushed. */
const FLUSH_GRACE_MS = 120;
export const DEFAULT_PAUSE_MS = 800;

/** @param {ArrayBuffer[]} frames */
function toBase64(frames) {
  let s = '';
  for (const f of frames) {
    const b = new Uint8Array(f);
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

/**
 * @typedef {'starting' | 'waiting' | 'hearing'} LiveState `waiting`: the microphone is open and nobody speaks
 * @typedef {object} LiveOptions
 * @property {Client} client
 * @property {string} [language] two letters or a locale; without it the daemon's setting applies
 * @property {number} [pauseMs] the silence that ends a sentence
 * @property {(text: string, done: boolean) => void} onText the sentence being spoken so far; `done` once it is finished
 * @property {(state: LiveState) => void} [onState]
 * @property {(level: number) => void} [onLevel] how loud the microphone is, 0 to 1, ten times a second
 * @property {(key: 'denied' | 'noMic' | 'failed', detail?: string) => void} onError the microphone or the host failed; it has stopped
 */

/**
 * Opens the microphone and dictates until `stop`.
 * @param {LiveOptions} o
 * @returns {{ stop(): void, mute(on: boolean): void }} `mute` drops what is heard meanwhile (while the app itself speaks)
 */
export function startLive(o) {
  const { client } = o;
  const pauseMs = o.pauseMs ?? DEFAULT_PAUSE_MS;
  let stopped = false;
  let muted = false;
  /** @type {MediaStream | null} */
  let media = null;
  /** @type {AudioContext | null} */
  let audio = null;

  /** The stream at the daemon; it ends on its own after a long silence, and a new one starts with the next sentence. */
  /** @type {Promise<string | null> | null} */
  let stream = null;
  /** @type {string | null} */
  let streamId = null;
  /** @type {ArrayBuffer[]} */
  let outbox = [];
  let sending = Promise.resolve();

  const ensureStream = () => {
    stream ??= client
      .request('voice.liveStart', o.language ? { language: o.language } : {})
      .then((r) => {
        streamId = r.id;
        return r.id;
      })
      .catch((/** @type {unknown} */ e) => {
        stream = null;
        fail('failed', e instanceof Error ? e.message : String(e));
        return null;
      });
    return stream;
  };
  const dropStream = () => {
    stream = null;
    streamId = null;
    outbox = [];
  };
  const restartStream = () => {
    const id = streamId;
    dropStream();
    if (id) client.request('voice.liveStop', { id }).catch(() => {});
    void ensureStream();
  };
  const flushOutbox = () => {
    if (!outbox.length) return;
    const frames = outbox;
    outbox = [];
    sending = sending.then(async () => {
      const id = await ensureStream();
      if (!id || stopped) return;
      await client.request('voice.liveAudio', { id, data: toBase64(frames) }).catch(() => {
        if (streamId === id) dropStream();
      });
    });
  };
  const finishStream = () => {
    flushOutbox();
    sending = sending.then(async () => {
      const id = await stream;
      if (id && !stopped) await client.request('voice.liveFinish', { id }).catch(() => {});
    });
  };

  // one utterance: from the first sound to the pause after it
  /** @type {ArrayBuffer[]} */
  let preRoll = [];
  let noise = FLOOR / OVER_NOISE;
  let loud = 0;
  let speaking = false;
  let startedAt = 0;
  let quietMs = 0;
  let finals = '';
  let volatile = '';
  let textAt = 0;
  /** Set between the pause and the last words of the sentence. @type {ReturnType<typeof setTimeout> | null} */
  let flushing = null;

  const said = () => `${finals}${volatile}`.replace(/\s+/g, ' ').trim();
  /** @param {LiveState} s */
  const state = (s) => o.onState?.(s);
  /** @param {boolean} flushed the recogniser said the sentence was finished */
  const complete = (flushed) => {
    if (flushing) clearTimeout(flushing);
    flushing = null;
    const text = said();
    finals = '';
    volatile = '';
    // a recogniser that did not finish the sentence would go on with it in the next one: that one gets a new stream
    if (!flushed && !stopped) restartStream();
    if (text && !muted) o.onText(text, true);
    if (!stopped) state('waiting');
  };
  const endUtterance = () => {
    speaking = false;
    loud = 0;
    quietMs = 0;
    finishStream();
    flushing = setTimeout(() => complete(false), FLUSH_TIMEOUT_MS);
  };

  /** @param {{ pcm: ArrayBuffer, rms: number }} f */
  const onFrame = ({ pcm, rms }) => {
    if (stopped) return;
    o.onLevel?.(Math.min(1, rms * 6));
    if (muted) return;
    const now = performance.now();
    const threshold = Math.max(FLOOR, noise * OVER_NOISE);
    const isLoud = rms > threshold;
    if (!speaking) {
      // the room as it sounds when nobody speaks; it rises slowly, so a voice does not become the background
      noise += (rms - noise) * (rms < noise ? 0.3 : 0.02);
      preRoll.push(pcm);
      if (preRoll.length > PRE_ROLL) preRoll.shift();
      loud = isLoud ? loud + 1 : 0;
      if (loud < 2 || flushing) return;
      speaking = true;
      startedAt = textAt = now;
      quietMs = 0;
      outbox.push(...preRoll);
      preRoll = [];
      state('hearing');
      flushOutbox();
      return;
    }
    outbox.push(pcm);
    if (outbox.length >= 2) flushOutbox();
    quietMs = isLoud ? 0 : quietMs + FRAME_MS;
    const words = said().length > 0;
    // music and talk in the room never go quiet: there the sentence ends when no new word came for a while
    const still = words && now - textAt > Math.max(pauseMs, 1500);
    const empty = !words && now - startedAt > NO_WORDS_MS;
    if (empty) noise = Math.max(noise, rms / OVER_NOISE);
    if (quietMs >= pauseMs || still || empty || now - startedAt > MAX_UTTERANCE_MS) endUtterance();
  };

  const offLive = client.on('voice.live', (e) => {
    if (e.id !== streamId) return;
    if (e.end) {
      dropStream();
      if (e.error && !stopped) fail('failed', e.error);
      return;
    }
    if (e.text !== undefined) {
      // words that come after their sentence was given up on belong to no sentence
      if (!speaking && !flushing) return;
      if (e.final) {
        finals += e.text;
        volatile = '';
      } else volatile = e.text;
      textAt = performance.now();
      const text = said();
      if (text && !muted && (speaking || flushing)) o.onText(text, false);
    }
    if (e.flushed && flushing) {
      clearTimeout(flushing);
      flushing = setTimeout(() => complete(true), FLUSH_GRACE_MS);
    }
  });
  // the daemon dropped the stream with the connection
  const offReconnect = client.on('reconnected', dropStream);

  /**
   * @param {'denied' | 'noMic' | 'failed'} key
   * @param {string} [detail]
   */
  function fail(key, detail) {
    if (stopped) return;
    stop();
    o.onError(key, detail);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (flushing) clearTimeout(flushing);
    offLive();
    offReconnect();
    for (const track of media?.getTracks() ?? []) track.stop();
    audio?.close().catch(() => {});
    const id = streamId;
    void Promise.resolve(stream).then((started) => {
      const open = started ?? id;
      if (open) client.request('voice.liveStop', { id: open }).catch(() => {});
    });
  }

  state('starting');
  void (async () => {
    try {
      media = await navigator.mediaDevices.getUserMedia(micConstraints());
    } catch (e) {
      const name = /** @type {DOMException} */ (e)?.name;
      return fail(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : name === 'NotFoundError' ? 'noMic' : 'failed');
    }
    if (stopped) {
      for (const track of media.getTracks()) track.stop();
      return;
    }
    try {
      // the browser resamples to 16 kHz where it can; the worklet does the rest
      try {
        audio = new AudioContext({ sampleRate: 16000 });
      } catch {
        audio = new AudioContext();
      }
      await audio.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url).href);
      if (stopped) return void audio.close().catch(() => {});
      const node = new AudioWorkletNode(audio, 'ez-pcm', { numberOfInputs: 1, numberOfOutputs: 1 });
      node.port.onmessage = (e) => onFrame(e.data);
      // a node that leads nowhere is not run: it goes to the output through a gain of zero
      const silent = audio.createGain();
      silent.gain.value = 0;
      audio.createMediaStreamSource(media).connect(node).connect(silent).connect(audio.destination);
      await audio.resume();
      // the recogniser takes a moment the first time: it starts now, not with the first word
      void ensureStream();
      state('waiting');
    } catch (e) {
      fail('failed', e instanceof Error ? e.message : String(e));
    }
  })();

  return {
    stop,
    mute(on) {
      muted = on;
      if (!on) return;
      preRoll = [];
      outbox = [];
      loud = 0;
      if (speaking) endUtterance();
    },
  };
}
