// The microphone in both composers: speech becomes text at the caret, by whichever route this environment has (core/voice.js).

import { errText } from '../../core/errors.js';
import { startLive } from '../../core/live-voice.js';
import { h, icon, t, uiLang } from '../../core/ui.js';
import {
  MAX_SECONDS,
  micConstraints,
  recordingType,
  speechLang,
  speechRecognition,
  transcribe,
  voiceRoute,
  watchVoice,
} from '../../core/voice.js';

/** `starting`: the microphone is asked for and not recording yet. @typedef {'idle' | 'starting' | 'listening' | 'transcribing'} VoiceState */

/** Speech recognition errors that the user should hear about; `aborted` is a stop, not a failure. */
const SPEECH_ERRORS = /** @type {Record<string, string>} */ ({
  'not-allowed': 'denied',
  'service-not-allowed': 'denied',
  'no-speech': 'noSpeech',
  'audio-capture': 'noMic',
  network: 'network',
  'language-not-supported': 'language',
});

/** @param {string} key */
const notify = (key, body = '') =>
  window.dispatchEvent(
    new CustomEvent('ez:toast', { detail: { key: 'voice', tone: 'danger', title: t(`voice.errors.${key}`), ...(body ? { body } : {}) } }),
  );

/**
 * @param {{ client: Client, ta: HTMLTextAreaElement }} o
 * @returns {{ el: HTMLButtonElement, cancel: () => void }} `cancel` stops without adding more text, for a message that is sent
 */
export function createVoiceButton({ client, ta }) {
  /** @type {VoiceState} */
  let state = 'idle';
  /** @type {import('../../core/voice.js').VoiceRoute | null} */
  let route = null;
  /** Stops what runs; with `keep` false nothing it heard reaches the field any more. @type {((keep: boolean) => void) | null} */
  let halt = null;
  /** The language set in Settings, '' for the browser's own. */
  let spoken = '';

  const el = h('button', {
    type: 'button',
    class: 'ez-pill',
    'data-part': 'composer-voice',
    hidden: true,
    // the field keeps the focus: macOS dictates into the field that has it
    onmousedown: (/** @type {MouseEvent} */ e) => route === 'native' && e.preventDefault(),
    onclick: () => {
      if (state === 'idle') start();
      else if (state !== 'transcribing') halt?.(true);
    },
  });
  const paint = () => {
    el.dataset.state = state;
    el.setAttribute('data-route', route ?? '');
    el.hidden = !route;
    const label = state === 'idle' ? t('voice.start') : state === 'transcribing' ? t('voice.transcribing') : t('voice.listening');
    el.setAttribute('aria-label', label);
    el.title = label;
    // the native dictation shows its own state; this button only opens it
    if (route === 'native') el.removeAttribute('aria-pressed');
    else el.setAttribute('aria-pressed', String(state === 'starting' || state === 'listening'));
    el.setAttribute('aria-busy', String(state === 'transcribing'));
    el.replaceChildren(state === 'transcribing' ? h('span', { class: 'ez-spin' }) : icon('mic'));
  };
  /** Escape stops from anywhere while it listens, before a menu or the suggestions take the key. @param {KeyboardEvent} e */
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    halt?.(true);
  };
  /** @param {VoiceState} next */
  const setState = (next) => {
    const stoppable = (/** @type {VoiceState} */ x) => x === 'starting' || x === 'listening';
    if (stoppable(next) && !stoppable(state)) document.addEventListener('keydown', onKey, true);
    if (!stoppable(next)) document.removeEventListener('keydown', onKey, true);
    state = next;
    if (next === 'idle') halt = null;
    paint();
  };
  /** Each start is a run; what an earlier run reports late changes nothing. */
  let runs = 0;

  /**
   * The text this run put in the field, which the next words replace; it starts at the caret.
   * @returns {(text: string) => void}
   */
  const spanAtCaret = () => {
    let start = ta.selectionStart;
    let put = '';
    return (text) => {
      // typed over or sent meanwhile: carry on at the caret
      if (ta.value.slice(start, start + put.length) !== put) {
        start = ta.selectionStart;
        put = '';
      }
      const before = ta.value.slice(0, start);
      const words = text.trim();
      const next = words ? (before && !/\s$/.test(before) ? ' ' : '') + words : '';
      ta.value = before + next + ta.value.slice(start + put.length);
      put = next;
      const caret = start + next.length;
      ta.setSelectionRange(caret, caret);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    };
  };

  function start() {
    if (route === 'live') live(++runs);
    else if (route === 'native') native();
    else if (route === 'speech') listen(++runs);
    else if (route === 'record') record(++runs);
  }

  /** The system dictates after a click here until it is stopped; it must not go on typing elsewhere. */
  let dictating = false;
  const endDictation = () => {
    if (!dictating) return;
    dictating = false;
    window.removeEventListener('blur', endDictation);
    window.ezaiDesktop?.dictate?.(true).catch(() => {});
  };
  ta.addEventListener('blur', endDictation);

  async function native() {
    ta.focus();
    try {
      dictating = (await window.ezaiDesktop?.dictate?.()) === true;
      if (dictating) window.addEventListener('blur', endDictation);
    } catch {
      notify('failed');
    }
  }

  /** The host writes along while you speak; each pause finishes a sentence, and it goes on until it is stopped. @param {number} run */
  function live(run) {
    const mine = () => run === runs;
    const write = spanAtCaret();
    /** The sentences this run finished. */
    let before = '';
    let keeping = true;
    const session = startLive({
      client,
      language: speechLang(spoken || uiLang()),
      onText: (text, done) => {
        if (!keeping || !mine()) return;
        const all = before ? `${before} ${text}` : text;
        write(all);
        if (done) before = all;
      },
      onState: (s) => mine() && state !== 'idle' && setState(s === 'starting' ? 'starting' : 'listening'),
      onError: (key, detail) => {
        if (!mine()) return;
        setState('idle');
        notify(key, detail);
      },
    });
    halt = (keep) => {
      keeping = keep;
      session.stop();
      setState('idle');
    };
    setState('starting');
  }

  /** @param {number} run */
  function listen(run) {
    const Recognition = speechRecognition();
    if (!Recognition) return;
    const mine = () => run === runs;
    const rec = new Recognition();
    rec.lang = speechLang(spoken);
    rec.continuous = true;
    rec.interimResults = true;
    const write = spanAtCaret();
    let live = true;
    rec.onresult = (e) => {
      if (live && mine()) write(Array.from(e.results, (r) => r[0]?.transcript ?? '').join(''));
    };
    rec.onerror = (e) => {
      if (!live || !mine() || e.error === 'aborted') return;
      const key = SPEECH_ERRORS[e.error];
      notify(key ?? 'failed', key ? '' : e.error);
    };
    rec.onend = () => {
      if (mine()) setState('idle');
    };
    halt = (keep) => {
      live = keep;
      if (keep) rec.stop();
      else {
        rec.abort();
        setState('idle');
      }
    };
    setState('listening');
    try {
      rec.start();
    } catch {
      setState('idle');
      notify('failed');
    }
  }

  /** @param {number} run */
  async function record(run) {
    const mine = () => run === runs;
    let live = true;
    halt = (keep) => {
      live = keep;
      setState('idle');
    };
    setState('starting');
    /** @type {MediaStream} */
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(micConstraints());
    } catch (e) {
      if (!mine() || !live) return;
      setState('idle');
      const name = /** @type {DOMException} */ (e)?.name;
      notify(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : name === 'NotFoundError' ? 'noMic' : 'failed');
      return;
    }
    if (!mine() || state !== 'starting') {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const type = recordingType();
    const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    /** @type {Blob[]} */
    const parts = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) parts.push(e.data);
    };
    const limit = setTimeout(() => mine() && halt?.(true), MAX_SECONDS * 1000);
    rec.onstop = async () => {
      clearTimeout(limit);
      for (const track of stream.getTracks()) track.stop();
      if (!live || !mine()) return;
      const write = spanAtCaret();
      halt = (keep) => {
        if (keep) return;
        live = false;
        setState('idle');
      };
      setState('transcribing');
      try {
        const text = await transcribe(client, new Blob(parts, { type: rec.mimeType || type }));
        if (!live || !mine()) return;
        if (text.trim()) write(text);
        else notify('noSpeech');
      } catch (e) {
        if (live && mine()) notify('failed', errText(e));
      }
      if (live && mine()) setState('idle');
    };
    halt = (keep) => {
      live = keep;
      if (rec.state !== 'inactive') rec.stop();
      if (!keep) setState('idle');
    };
    rec.start(1000);
    setState('listening');
  }

  let wasConnected = false;
  const off = watchVoice(client, (status) => {
    if (el.isConnected) wasConnected = true;
    else if (wasConnected) return off?.();
    spoken = status?.language ?? '';
    route = voiceRoute(status);
    if (!route && state !== 'idle') halt?.(false);
    paint();
  });
  paint();

  return {
    el,
    cancel: () => {
      if (state !== 'idle') halt?.(false);
    },
  };
}
