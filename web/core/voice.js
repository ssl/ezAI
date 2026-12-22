// How the voice button turns speech into text here: live dictation on the host (voice.liveStart, core/live-voice.js), the
// dictation of macOS in the desktop app, the browser's own speech recognition, or a recording the daemon transcribes
// (voice.transcribe).

import { toBase64 } from './attachments.js';
import { MIB } from './format.js';

/** Mirrors VOICE_LIMITS in daemon/src/modules/voice.ts. */
export const MAX_SECONDS = 300;
const CHUNK = MIB;
/** The daemon gives ffmpeg a minute and whisper-cli five. */
const TRANSCRIBE_TIMEOUT_MS = 7 * 60_000;

/** @typedef {'live' | 'native' | 'speech' | 'record'} VoiceRoute */

/** @returns {EzSpeechRecognitionCtor | null} */
export const speechRecognition = () => window.SpeechRecognition ?? window.webkitSpeechRecognition ?? null;

export const canRecord = () => isSecureContext && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';

/** The microphone can go to the host as it is spoken. */
export const canStream = () =>
  isSecureContext &&
  !!navigator.mediaDevices?.getUserMedia &&
  typeof AudioWorkletNode !== 'undefined' &&
  typeof AudioContext !== 'undefined';

/**
 * What this device can use, in the order an automatic choice takes them. The recogniser of the desktop app's Chromium
 * does not work, so there it is the dictation of macOS or a recording.
 * @param {VoiceStatus | null} status
 * @returns {VoiceRoute[]}
 */
export function voiceRoutes(status) {
  const desktop = window.ezaiDesktop;
  /** @type {VoiceRoute[]} */
  const routes = [];
  if (canStream() && status?.live) routes.push('live');
  if (desktop?.dictate) routes.push('native');
  if (!desktop && speechRecognition()) routes.push('speech');
  if (canRecord() && status?.ready) routes.push('record');
  return routes;
}

/**
 * The route chosen for this device when it is there, else the first one that is.
 * @param {VoiceStatus | null} status
 * @returns {VoiceRoute | null}
 */
export function voiceRoute(status) {
  const routes = voiceRoutes(status);
  const chosen = voicePrefs().route;
  return chosen !== 'auto' && routes.includes(chosen) ? chosen : (routes[0] ?? null);
}

/** @typedef {{ route: 'auto' | VoiceRoute, mute: boolean }} VoicePrefs */
const PREFS_KEY = 'ezai.voice';
const ROUTES = ['auto', 'live', 'native', 'speech', 'record'];

/**
 * How this device turns speech into text, kept in the browser: each device has its own ways.
 * @returns {VoicePrefs}
 */
export function voicePrefs() {
  /** @type {VoicePrefs} */
  const prefs = { route: 'auto', mute: false };
  try {
    const stored = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null');
    if (ROUTES.includes(stored?.route)) prefs.route = stored.route;
    if (typeof stored?.mute === 'boolean') prefs.mute = stored.mute;
  } catch {}
  return prefs;
}

/** @param {Partial<VoicePrefs>} patch */
export function setVoicePrefs(patch) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...voicePrefs(), ...patch }));
  } catch {}
  for (const [sub, status] of everySub) sub(status());
}

/**
 * The microphone as a recording asks for it. Echo cancellation runs through the voice processing of macOS, which lowers
 * all other sound while it listens; without it music and calls go on at their own volume.
 * @returns {MediaStreamConstraints}
 */
export const micConstraints = () =>
  voicePrefs().mute ? { audio: true } : { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } };

/** The languages Settings offers; '' leaves it to the browser or to Whisper. */
export const VOICE_LANGUAGES = ['', 'nl', 'en', 'de', 'fr', 'es'];
const REGIONS = /** @type {Record<string, string>} */ ({ nl: 'nl-NL', en: 'en-US', de: 'de-DE', fr: 'fr-FR', es: 'es-ES' });

/**
 * What the browser's recogniser listens for.
 * @param {string} language two letters, or '' for the browser's own language
 */
export const speechLang = (language) => REGIONS[language] ?? (language || navigator.language || 'en-US');

/** The language comes from the daemon, and so does whether it can transcribe a recording. */
const needsStatus = () => !!speechRecognition() || canRecord() || canStream();

/** @type {WeakMap<Client, { status: VoiceStatus | null, subs: Set<(s: VoiceStatus | null) => void> }>} */
const watched = new WeakMap();
/** Every watcher with a way to its last status, told again when the choice for this device changes. */
/** @type {Map<(s: VoiceStatus | null) => void, () => VoiceStatus | null>} */
const everySub = new Map();

/**
 * Calls `fn` with the daemon's voice status now and after every change.
 * @param {Client} client
 * @param {(status: VoiceStatus | null) => void} fn
 * @returns {() => void} stops
 */
export function watchVoice(client, fn) {
  // a composer built on its own, without a daemon, still has the browser's recogniser
  if (!client || !needsStatus()) {
    everySub.set(fn, () => null);
    fn(null);
    return () => {
      everySub.delete(fn);
    };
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
  const entry = w;
  entry.subs.add(fn);
  everySub.set(fn, () => entry.status);
  fn(entry.status);
  return () => {
    entry.subs.delete(fn);
    everySub.delete(fn);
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
 * @param {string} [language] two letters; without it the daemon's setting applies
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
