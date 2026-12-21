// How the voice button turns speech into text here: the dictation of macOS in the desktop app, the browser's own speech
// recognition, or a recording the daemon transcribes (voice.transcribe).

import { toBase64 } from './attachments.js';
import { MIB } from './format.js';

/** Mirrors VOICE_LIMITS in daemon/src/modules/voice.ts. */
export const MAX_SECONDS = 300;
const CHUNK = MIB;
/** The daemon gives ffmpeg a minute and whisper-cli five. */
const TRANSCRIBE_TIMEOUT_MS = 7 * 60_000;

/** @typedef {'native' | 'speech' | 'record'} VoiceRoute */

/** @returns {EzSpeechRecognitionCtor | null} */
export const speechRecognition = () => window.SpeechRecognition ?? window.webkitSpeechRecognition ?? null;

export const canRecord = () => isSecureContext && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';

/**
 * The desktop app's Chromium has a recogniser that does not work and no microphone permission, so it only dictates natively.
 * @param {VoiceStatus | null} status
 * @returns {VoiceRoute | null}
 */
export function voiceRoute(status) {
  const desktop = window.ezaiDesktop;
  if (desktop) return desktop.dictate ? 'native' : null;
  if (speechRecognition()) return 'speech';
  return canRecord() && status?.ready ? 'record' : null;
}

/** Only a recording needs the daemon's speech to text. */
const needsStatus = () => !window.ezaiDesktop && !speechRecognition() && canRecord();

/** @type {WeakMap<Client, { status: VoiceStatus | null, subs: Set<(s: VoiceStatus | null) => void> }>} */
const watched = new WeakMap();

/**
 * Calls `fn` with the daemon's voice status now and after every change.
 * @param {Client} client
 * @param {(status: VoiceStatus | null) => void} fn
 * @returns {() => void} stops
 */
export function watchVoice(client, fn) {
  if (!needsStatus()) {
    fn(null);
    return () => {};
  }
  let w = watched.get(client);
  if (!w) {
    const entry = { status: /** @type {VoiceStatus | null} */ (null), subs: new Set() };
    const set = (/** @type {VoiceStatus | null} */ s) => {
      entry.status = s;
      for (const sub of entry.subs) sub(s);
    };
    const load = () =>
      client
        .request('voice.status')
        .then(set)
        .catch(() => {});
    client.on('voice.updated', (e) => set(e.status));
    client.on('reconnected', load);
    load();
    w = entry;
    watched.set(client, w);
  }
  const subs = w.subs;
  subs.add(fn);
  fn(w.status);
  return () => {
    subs.delete(fn);
  };
}

/** The first type this browser records in that the daemon reads. */
export function recordingType() {
  return (
    ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/ogg', 'audio/mp4'].find((t) =>
      MediaRecorder.isTypeSupported(t),
    ) ?? ''
  );
}

/**
 * Sends a recording in chunks and resolves with its text.
 * @param {Client} client
 * @param {Blob} audio
 * @param {string} language two letters
 */
export async function transcribe(client, audio, language) {
  /** @type {string | undefined} */
  let id;
  let offset = 0;
  for (;;) {
    const data = await toBase64(audio.slice(offset, offset + CHUNK));
    const r = await client.request(
      'voice.transcribe',
      id ? { id, offset, data } : { size: audio.size, mediaType: audio.type || 'audio/webm', language, data },
      { timeoutMs: TRANSCRIBE_TIMEOUT_MS },
    );
    if (r.text !== null) return r.text;
    id = r.id;
    offset = r.received;
  }
}
