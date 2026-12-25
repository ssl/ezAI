// The Master as the web app keeps it: every session with what it does, the master's log and settings, and the one
// microphone that stays on while you move through the app. One hub per connection; views subscribe to it.

import { startLive } from './live-voice.js';
import { navigate, t, uiLang } from './ui.js';
import { canStream, speechLang, speechRecognition, watchVoice } from './voice.js';

/** @typedef {'off' | 'starting' | 'waiting' | 'hearing'} MicState */
/** @typedef {'sessions' | 'entries' | 'settings' | 'mic' | 'live' | 'level'} MasterChange */
/** What became of the last sentence when it is no line of the log: not for the master, or it could not be sent. @typedef {{ text: string, tone: 'hint' | 'error' }} MasterNote */
/**
 * @typedef {object} MasterHub
 * @property {() => boolean} loaded
 * @property {() => string} error why the master could not be loaded; '' when it was
 * @property {() => MasterSession[]} sessions
 * @property {() => MasterEntry[]} entries oldest first
 * @property {() => MasterSettings | null} settings
 * @property {() => { profileId: string, model: string } | null} account
 * @property {() => MicState} mic
 * @property {() => boolean} canListen this device has a way to hear
 * @property {() => { text: string, heard: boolean }} live what is being said now; `heard` false once it turned out not to be for the master
 * @property {() => number} level how loud the microphone is, 0 to 1
 * @property {() => MasterNote | null} note what became of the last sentence, until the next line of the log
 * @property {() => void} toggleMic
 * @property {(text: string) => Promise<void>} say a typed line
 * @property {(id: string, ok: boolean) => Promise<void>} confirm
 * @property {(patch: Partial<MasterSettings>) => Promise<void>} set
 * @property {() => Promise<void>} clear empties the log
 * @property {(sid: string, allow: boolean) => Promise<void>} answer answers everything the session waits for
 * @property {(fn: (what: MasterChange) => void) => () => void} subscribe
 */

/**
 * What an entry comes to, in one line: the master's own answer, else what it did, the question it asks, or why it failed.
 * @param {MasterEntry} e
 */
export function entrySummary(e) {
  const pending = e.state === 'confirm' ? e.actions.find((a) => a.state === 'pending') : null;
  if (pending) return t('master.ask', { detail: pending.detail ?? '', session: pending.session ?? '' });
  if (e.state === 'working') return t('master.working');
  if (e.unclear) return t('master.unclear');
  if (e.say) return e.say;
  if (e.state === 'failed' && e.error) return e.error;
  return e.actions
    .map((a) => {
      const line = t(`master.actions.${a.do}`, { session: a.session ?? '' });
      return a.state === 'failed'
        ? `${line}: ${a.error ?? t('master.failed')}`
        : a.state === 'skipped'
          ? `${line}: ${t('master.skipped')}`
          : line;
    })
    .join('. ');
}

/** How long a sentence that was not for the master stays on screen. */
const HEARD_MS = 2000;
const MAX_ENTRIES = 200;

/** @type {WeakMap<Client, MasterHub>} */
const hubs = new WeakMap();

/**
 * @param {Client} client
 * @returns {MasterHub}
 */
export function masterHub(client) {
  let hub = hubs.get(client);
  if (!hub) {
    hub = createHub(client);
    hubs.set(client, hub);
  }
  return hub;
}

/**
 * @param {Client} client
 * @returns {MasterHub}
 */
function createHub(client) {
  let loaded = false;
  let error = '';
  /** @type {Map<string, MasterSession>} */
  const sessions = new Map();
  /** @type {MasterEntry[]} */
  let entries = [];
  /** @type {MasterSettings | null} */
  let settings = null;
  /** @type {{ profileId: string, model: string } | null} */
  let account = null;
  /** @type {Set<(what: MasterChange) => void>} */
  const subs = new Set();
  /** @param {MasterChange} what */
  const tell = (what) => {
    for (const fn of subs) fn(what);
  };

  /** @type {MicState} */
  let mic = 'off';
  let live = { text: '', heard: true };
  /** @type {MasterNote | null} */
  let note = null;
  /** @param {MasterNote | null} next */
  const setNote = (next) => {
    note = next;
    tell('entries');
  };
  let level = 0;
  /** @type {{ stop(): void, mute(on: boolean): void } | null} */
  let listening = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let fading = null;
  /** The entries this device asked for: it shows the session they open and reads their answer out. @type {Set<string>} */
  const mine = new Set();
  /** @type {Set<string>} entries whose answer or question was read out */
  const spoken = new Set();
  /** @type {VoiceStatus | null} */
  let voice = null;
  watchVoice(client, (s) => {
    voice = s;
    tell('mic');
  });

  /** @param {MasterEntry} e */
  const upsert = (e) => {
    const gone = e.state === 'done' && !e.actions.length && !e.say;
    const i = entries.findIndex((x) => x.id === e.id);
    if (gone) {
      if (i >= 0) entries.splice(i, 1);
    } else if (i >= 0) entries[i] = e;
    else entries = [...entries, e].slice(-MAX_ENTRIES);
  };

  const load = () =>
    client
      .request('master.status')
      .then((s) => {
        loaded = true;
        error = '';
        sessions.clear();
        for (const x of s.sessions) sessions.set(x.id, x);
        entries = s.entries;
        settings = s.settings;
        account = s.account;
        tell('sessions');
        tell('entries');
        tell('settings');
      })
      .catch((/** @type {unknown} */ e) => {
        error = e instanceof Error ? e.message : String(e);
        tell('settings');
      });

  client.on('master.session', (e) => {
    sessions.set(e.session.id, e.session);
    tell('sessions');
  });
  client.on('session.deleted', (e) => {
    if (sessions.delete(e.id)) tell('sessions');
  });
  client.on('session.updated', (e) => {
    // an archived or hidden session leaves the screen; the rest comes as master.session
    if ((e.session.archived || e.session.hidden) && sessions.delete(e.session.id)) tell('sessions');
  });
  client.on('master.entry', (e) => {
    const e0 = e.entry;
    // a sentence the master found no command in is no line, but the one who said it is told
    const nothing = e0.state === 'done' && !e0.actions.length && !e0.say;
    note = nothing && (mine.has(e0.id) || mic !== 'off') ? { text: t('master.note.nothing'), tone: 'hint' } : null;
    upsert(e.entry);
    tell('entries');
    react(e.entry);
  });
  client.on('master.cleared', () => {
    entries = [];
    tell('entries');
  });
  client.on('master.updated', (e) => {
    const pause = settings?.pauseMs;
    settings = e.settings;
    account = e.account;
    tell('settings');
    // the pause is part of how the microphone listens
    if (listening && pause !== e.settings.pauseMs) {
      stopMic();
      startMic();
    }
  });
  client.on('reconnected', load);
  load();

  /** A short tone: the master heard the sentence and works on it. */
  function chime() {
    if (!settings?.speak || typeof AudioContext === 'undefined') return;
    try {
      const audio = new AudioContext();
      const tone = audio.createOscillator();
      const gain = audio.createGain();
      tone.frequency.value = 660;
      gain.gain.setValueAtTime(0.08, audio.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.12);
      tone.connect(gain).connect(audio.destination);
      tone.start();
      tone.stop(audio.currentTime + 0.13);
      tone.onended = () => audio.close().catch(() => {});
    } catch {}
  }

  /** @param {string} text */
  function speak(text) {
    if (!settings?.speak || !text || typeof speechSynthesis === 'undefined') return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = speechLang(voice?.language || uiLang());
    // it must not hear itself
    listening?.mute(true);
    u.onend = u.onerror = () => {
      if (!speechSynthesis.speaking && !speechSynthesis.pending) listening?.mute(false);
    };
    speechSynthesis.speak(u);
  }

  /**
   * What an entry asks of this device: the session to show, and what to say out loud.
   * @param {MasterEntry} e
   */
  function react(e) {
    // lines the master adds of its own accord are for the device that talks to it
    const here = mine.has(e.id) || mic !== 'off' || (e.heard === '' && mine.size > 0);
    if (!here) return;
    if (e.state === 'confirm' && !spoken.has(`${e.id}?`)) {
      spoken.add(`${e.id}?`);
      speak(entrySummary(e));
    }
    if (e.state !== 'done' && e.state !== 'failed') return;
    if (spoken.has(e.id)) return;
    spoken.add(e.id);
    // the feed is for reading: a session's every word out loud would never stop
    if ((e.actions.length || e.say || e.error) && !e.actions.some((a) => a.do === 'says')) speak(entrySummary(e));
    const open = mine.has(e.id) ? e.actions.find((a) => a.do === 'open' && a.sid) : null;
    if (open?.sid) navigate(`/s/${encodeURIComponent(open.sid)}`);
  }

  /** @param {string} text @param {boolean} voiced */
  async function send(text, voiced) {
    const r = await client.request('master.say', { text, ...(voiced ? { voice: true } : {}) });
    if (r.entry) {
      mine.add(r.entry.id);
      if (voiced) chime();
    }
    return r.heard;
  }

  /** @param {string} text @param {boolean} heard */
  function showLive(text, heard) {
    if (fading) clearTimeout(fading);
    fading = null;
    live = { text, heard };
    tell('live');
  }
  /** A finished sentence: to the master, and off the screen once it answered. @param {string} text */
  function utter(text) {
    showLive(text, true);
    send(text, true)
      .then((heard) => {
        if (!heard) setNote({ text: t('master.note.wake', { word: settings?.wakeWord ?? 'master' }), tone: 'hint' });
        if (live.text !== text) return;
        // a sentence the master took is a line of the log from here on
        if (heard) return showLive('', true);
        showLive(text, false);
        fading = setTimeout(() => showLive('', true), HEARD_MS);
      })
      .catch((/** @type {unknown} */ e) => {
        setNote({ text: e instanceof Error ? e.message : String(e), tone: 'error' });
        if (live.text === text) showLive('', true);
      });
  }

  /** @param {MicState} next */
  const setMic = (next) => {
    if (mic === next) return;
    mic = next;
    if (next === 'off') {
      level = 0;
      showLive('', true);
    }
    tell('mic');
  };

  const liveRoute = () => canStream() && !!voice?.live;
  const canListen = () => liveRoute() || (!window.ezaiDesktop && !!speechRecognition());

  function startMic() {
    if (listening || !canListen()) return;
    if (liveRoute()) {
      listening = startLive({
        client,
        // no language chosen for speech: the one the app is in, which says more than the browser's
        language: speechLang(voice?.language || uiLang()),
        pauseMs: settings?.pauseMs,
        onText: (text, done) => (done ? utter(text) : showLive(text, true)),
        onState: (s) => setMic(s),
        onLevel: (v) => {
          level = v;
          tell('level');
        },
        onError: (key, detail) => {
          listening = null;
          setMic('off');
          window.dispatchEvent(
            new CustomEvent('ez:toast', {
              detail: { key: 'voice', tone: 'danger', title: t(`voice.errors.${key}`), ...(detail ? { body: detail } : {}) },
            }),
          );
        },
      });
      return;
    }
    listening = browserListening();
  }

  /**
   * The browser's own recogniser, where the host cannot dictate live: it ends after a silence and is started again.
   * @returns {{ stop(): void, mute(on: boolean): void }}
   */
  function browserListening() {
    const Recognition = speechRecognition();
    let on = true;
    let muted = false;
    /** @type {EzSpeechRecognition | null} */
    let rec = null;
    const begin = () => {
      if (!on || !Recognition) return;
      rec = new Recognition();
      rec.lang = speechLang(voice?.language || uiLang());
      rec.continuous = true;
      rec.interimResults = true;
      let sent = 0;
      rec.onresult = (e) => {
        if (muted) return;
        const results = Array.from(e.results);
        for (; sent < results.length && results[sent]?.isFinal; sent++) utter((results[sent]?.[0]?.transcript ?? '').trim());
        const rest = results
          .slice(sent)
          .map((r) => r[0]?.transcript ?? '')
          .join('')
          .trim();
        if (rest) showLive(rest, true);
        setMic(rest ? 'hearing' : 'waiting');
      };
      rec.onerror = (e) => {
        if (e.error !== 'not-allowed' && e.error !== 'service-not-allowed' && e.error !== 'audio-capture') return;
        on = false;
        listening = null;
        setMic('off');
      };
      rec.onend = () => setTimeout(begin, 200);
      try {
        rec.start();
        setMic('waiting');
      } catch {
        on = false;
        listening = null;
        setMic('off');
      }
    };
    setMic('starting');
    begin();
    return {
      stop() {
        on = false;
        rec?.abort();
      },
      mute(next) {
        muted = next;
      },
    };
  }

  function stopMic() {
    listening?.stop();
    listening = null;
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    setMic('off');
  }

  return {
    loaded: () => loaded,
    error: () => error,
    sessions: () => [...sessions.values()],
    entries: () => entries,
    settings: () => settings,
    account: () => account,
    mic: () => mic,
    canListen,
    live: () => live,
    level: () => level,
    note: () => note,
    toggleMic: () => (listening ? stopMic() : startMic()),
    say: async (text) => {
      await send(text, false);
    },
    confirm: async (id, ok) => {
      await client.request('master.confirm', { id, ok });
    },
    set: async (patch) => {
      await client.request('master.set', patch);
    },
    clear: async () => {
      await client.request('master.clear');
    },
    answer: async (sid, allow) => {
      for (const a of sessions.get(sid)?.approvals ?? []) await client.request('sessions.approve', { id: sid, aid: a.aid, allow });
    },
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}
