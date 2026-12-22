// Speech to text for the voice button of browsers without speech recognition of their own: the recorded audio comes in
// chunks, goes to whisper.cpp on this computer or to an API account, and only the text is kept (by the client).
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VoiceBackend, VoiceModelName, VoiceStatus, VoiceTranscript } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Client, type Module, ProtoErr } from '../core/app.ts';
import { ezaiHome } from '../core/config.ts';
import { row } from '../core/db.ts';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import type { LiveSpeechStream } from '../lib/live-speech.ts';
import { defaultApiModel, downloadModel, ffmpegBin, modelFileName, transcribeApi, transcribeLocal, whisperBin } from '../lib/whisper.ts';

const MB = 1024 * 1024;
export const VOICE_LIMITS = {
  /** One recording; five minutes of browser Opus is about 1.5 MB. */
  audio: 10 * MB,
  chunk: MB,
  /** The local backend transcribes no more than this; the web app stops recording here too. */
  seconds: 300,
  /** Recordings that are still coming in, over all clients; the oldest make room. */
  pending: 8,
  /** Live streams at a time, over all clients; one per client. */
  liveStreams: 4,
  /** One frame of live audio: two seconds of 16 kHz Int16 PCM. */
  liveChunk: 64_000,
  /** Live audio comes in no faster than twice as fast as it is spoken, after a burst of this many bytes. */
  liveBurst: 320_000,
  /** A live stream that got no audio for this long is closed; the client starts a new one when someone speaks again. */
  liveIdleMs: 5 * 60_000,
  /** The audio one live stream takes, in bytes (an hour); the client starts a new one after it. */
  liveAudio: 115_200_000,
} as const;
const LIVE_RATE = 64_000;
const LIVE_LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const LIVE_REGIONS: Record<string, string> = { nl: 'nl-NL', en: 'en-US', de: 'de-DE', fr: 'fr-FR', es: 'es-ES' };

interface LiveStream {
  id: string;
  client: Client;
  stream: LiveSpeechStream | null;
  closed: boolean;
  received: number;
  /** Bytes the client may still send now (a bucket that fills at LIVE_RATE). */
  room: number;
  at: number;
  idle: NodeJS.Timeout | null;
}
/** A recording whose next chunk does not come within this time is dropped. */
const PENDING_TTL_MS = 2 * 60_000;
const MODEL_NAMES: readonly VoiceModelName[] = ['base', 'small', 'medium', 'large-v3-turbo', 'large-v3'];
const AUDIO_TYPE = /^audio\/([\w.+-]{1,40})$/;
const EXTENSIONS: Record<string, string> = { webm: 'webm', ogg: 'ogg', mp4: 'm4a', mpeg: 'mp3', wav: 'wav', 'x-wav': 'wav', flac: 'flac' };

interface VoiceConfig {
  backend: VoiceBackend | null;
  model: VoiceModelName;
  profileId: string | null;
  apiModel: string;
  /** Two letters, or '' to let the recogniser tell. */
  language: string;
}
const DEFAULT_CONFIG: VoiceConfig = { backend: null, model: 'large-v3-turbo', profileId: null, apiModel: '', language: '' };
const LANGUAGE = /^([a-z]{2})?$/;

interface Pending {
  id: string;
  client: string;
  size: number;
  mediaType: string;
  language: string | null;
  parts: Buffer[];
  received: number;
  at: number;
}

interface TranscribeParams {
  id?: string;
  size?: number;
  mediaType?: string;
  language?: string;
  offset?: number;
  data: string;
}

export const voiceModule: Module = {
  name: 'voice',
  init(app: App) {
    const dir = join(ezaiHome(), 'voice');
    const tmp = join(dir, 'tmp');
    // what a stopped daemon was transcribing is of no use to anyone
    rmSync(tmp, { recursive: true, force: true });
    const files = () => app.engines.whisper.models;
    const modelPath = (name: VoiceModelName) => join(dir, modelFileName(name));

    const readConfig = (): VoiceConfig => {
      const found = row<{ value: string }>(app.db, "SELECT value FROM kv WHERE key = 'voice'");
      const c = { ...DEFAULT_CONFIG };
      let stored: unknown = null;
      try {
        stored = found ? JSON.parse(found.value) : null;
      } catch {}
      if (!isRecord(stored)) return c;
      if (stored.backend === 'local' || stored.backend === 'api') c.backend = stored.backend;
      if (MODEL_NAMES.includes(stored.model as VoiceModelName)) c.model = stored.model as VoiceModelName;
      if (typeof stored.profileId === 'string') c.profileId = stored.profileId;
      if (typeof stored.apiModel === 'string' && stored.apiModel.length <= 100) c.apiModel = stored.apiModel;
      if (typeof stored.language === 'string' && LANGUAGE.test(stored.language)) c.language = stored.language;
      return c;
    };
    const writeConfig = (c: VoiceConfig) =>
      app.db
        .prepare(
          "INSERT INTO kv (key, value, updated_at) VALUES ('voice', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .run(JSON.stringify(c), new Date().toISOString());

    /** The API account transcriptions go to, when it still is one that can take them. */
    const apiProfile = (id: string | null) => {
      if (!id) return null;
      try {
        const p = app.service('profiles').get(id);
        return p.type === 'api' && p.protocol === 'openai' ? p : null;
      } catch {
        return null;
      }
    };

    const downloads = new Map<VoiceModelName, { received: number; ctl: AbortController }>();
    let downloadError: string | null = null;
    app.onStop(() => {
      for (const d of downloads.values()) d.ctl.abort();
    });

    const status = (): VoiceStatus => {
      const c = readConfig();
      const whisper = whisperBin() !== null;
      const ffmpeg = ffmpegBin() !== null;
      const models = files().map((m) => {
        const d = downloads.get(m.name);
        return { name: m.name, size: m.size, installed: !d && existsSync(modelPath(m.name)), ...(d ? { received: d.received } : {}) };
      });
      const p = apiProfile(c.profileId);
      const ready =
        c.backend === 'local'
          ? whisper && ffmpeg && !!models.find((m) => m.name === c.model)?.installed
          : c.backend === 'api'
            ? p !== null
            : false;
      return {
        backend: c.backend,
        ready,
        local: { whisper, ffmpeg, model: c.model, models, error: downloadError },
        api: { profileId: p ? p.id : null, model: c.apiModel, defaultModel: defaultApiModel(p?.preset) },
        language: c.language,
        live: app.engines.liveSpeech !== null,
      };
    };
    const changed = () => {
      const s = status();
      app.emit('voice.updated', { status: s });
      return s;
    };

    app.op('voice.status', { scope: 'sessions', handler: status });

    app.op('voice.set', {
      scope: 'admin',
      params: S.obj({
        backend: { anyOf: [S.str({ enum: ['local', 'api'] }), { type: 'null' }], optional: true },
        model: S.optStr({ enum: MODEL_NAMES }),
        profileId: { anyOf: [S.str({ minLength: 1, maxLength: 200 }), { type: 'null' }], optional: true },
        apiModel: S.optStr({ maxLength: 100 }),
        language: S.optStr({ maxLength: 2 }),
      }),
      audit: (p: Partial<VoiceConfig>) => `voice ${p.backend ?? ''}${p.profileId ? ` ${p.profileId}` : ''}`.trim(),
      handler: (p: Partial<VoiceConfig>) => {
        if (p.language !== undefined && !LANGUAGE.test(p.language))
          throw new ProtoErr('bad_request', 'language must be two letters or empty');
        if (p.profileId && !apiProfile(p.profileId))
          throw new ProtoErr('bad_request', `${p.profileId} is not an API account on the OpenAI protocol`);
        const next = { ...readConfig(), ...p };
        if (p.apiModel !== undefined) next.apiModel = p.apiModel.trim();
        writeConfig(next);
        return changed();
      },
    });

    let lastEmit = 0;
    app.op('voice.download', {
      scope: 'admin',
      params: S.obj({ model: S.str({ enum: MODEL_NAMES }) }),
      audit: (p: { model: VoiceModelName }) => `download ${modelFileName(p.model)}`,
      handler: ({ model }: { model: VoiceModelName }) => {
        const file = files().find((m) => m.name === model);
        if (!file) throw new ProtoErr('not_found', `unknown model ${model}`);
        if (downloads.has(model)) throw new ProtoErr('conflict', `${model} is already downloading`);
        if (existsSync(modelPath(model))) return status();
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const d = { received: 0, ctl: new AbortController() };
        downloads.set(model, d);
        downloadError = null;
        void downloadModel(`${app.engines.whisper.url}/${modelFileName(model)}`, modelPath(model), file, d.ctl.signal, (n) => {
          d.received = n;
          if (Date.now() - lastEmit >= 200) {
            lastEmit = Date.now();
            changed();
          }
        })
          .catch((e: unknown) => {
            if (!d.ctl.signal.aborted) {
              downloadError = errText(e);
              app.log.warn('a whisper model download failed', { model, error: downloadError });
            }
          })
          .finally(() => {
            if (downloads.get(model) === d) downloads.delete(model);
            changed();
          });
        return status();
      },
    });

    app.op('voice.remove', {
      scope: 'admin',
      params: S.obj({ model: S.str({ enum: MODEL_NAMES }) }),
      audit: (p: { model: VoiceModelName }) => `remove ${modelFileName(p.model)}`,
      handler: ({ model }: { model: VoiceModelName }) => {
        const d = downloads.get(model);
        if (d) {
          downloads.delete(model);
          d.ctl.abort();
        }
        rmSync(modelPath(model), { force: true });
        return changed();
      },
    });

    // recordings on their way in
    const pending = new Map<string, Pending>();
    const drop = (id: string) => pending.delete(id);
    app.bus.on('client.closed', (c: Client) => {
      for (const p of [...pending.values()]) if (p.client === c.id) drop(p.id);
    });
    const makeRoom = () => {
      const now = Date.now();
      for (const p of [...pending.values()]) if (now - p.at > PENDING_TTL_MS) drop(p.id);
      for (const p of [...pending.values()].sort((a, b) => a.at - b.at)) {
        if (pending.size < VOICE_LIMITS.pending) break;
        drop(p.id);
      }
    };

    // whisper.cpp takes every core it is given: one transcription at a time
    let localQueue: Promise<unknown> = Promise.resolve();
    const runLocal = (audio: Buffer, ext: string, language: string | null, model: VoiceModelName): Promise<string> => {
      const job = localQueue.then(async () => {
        const whisper = whisperBin();
        const ffmpeg = ffmpegBin();
        if (!whisper || !ffmpeg) throw new ProtoErr('unavailable', `${whisper ? 'ffmpeg' : 'whisper-cli'} is not installed`);
        if (!existsSync(modelPath(model))) throw new ProtoErr('unavailable', `the ${model} model is not downloaded`);
        mkdirSync(tmp, { recursive: true, mode: 0o700 });
        const base = join(tmp, randomBytes(12).toString('hex'));
        const input = `${base}.${ext}`;
        try {
          writeFileSync(input, audio, { mode: 0o600 });
          return await transcribeLocal({
            whisper,
            ffmpeg,
            model: modelPath(model),
            input,
            wav: `${base}.wav`,
            language: language ?? 'auto',
            seconds: VOICE_LIMITS.seconds,
          });
        } finally {
          rmSync(input, { force: true });
          rmSync(`${base}.wav`, { force: true });
        }
      });
      localQueue = job.catch(() => {});
      return job;
    };

    const transcribe = async (p: Pending, audio: Buffer): Promise<string> => {
      const c = readConfig();
      const sub = AUDIO_TYPE.exec(p.mediaType)?.[1] ?? '';
      const ext = EXTENSIONS[sub] ?? 'webm';
      const language = p.language ?? (c.language || null);
      if (c.backend === 'local') return runLocal(audio, ext, language, c.model);
      const profile = apiProfile(c.profileId);
      if (c.backend !== 'api' || !profile) throw new ProtoErr('unavailable', 'speech to text is not set up');
      const target = await app.service('profiles').apiTarget(profile.id);
      return transcribeApi(target, {
        audio,
        mediaType: p.mediaType,
        fileName: `audio.${ext}`,
        model: c.apiModel || defaultApiModel(profile.preset),
        language,
      });
    };

    app.op('voice.transcribe', {
      scope: 'sessions',
      params: S.obj({
        id: S.optStr({ minLength: 1, maxLength: 64 }),
        size: S.optInt({ minimum: 1 }),
        mediaType: S.optStr({ maxLength: 200 }),
        language: S.optStr({ minLength: 2, maxLength: 2 }),
        offset: S.optInt({ minimum: 0 }),
        data: S.str({ maxLength: Math.ceil(VOICE_LIMITS.chunk / 3) * 4 }),
      }),
      handler: async (q: TranscribeParams, { client }): Promise<VoiceTranscript> => {
        const chunk = Buffer.from(q.data, 'base64');
        if (chunk.length > VOICE_LIMITS.chunk) throw new ProtoErr('bad_request', `a chunk is larger than ${VOICE_LIMITS.chunk / MB} MB`);
        let p: Pending;
        if (q.id === undefined) {
          if (q.size === undefined) throw new ProtoErr('bad_request', 'a new recording needs its size');
          if (q.offset) throw new ProtoErr('bad_request', 'a new recording starts at offset 0');
          if (q.size > VOICE_LIMITS.audio) throw new ProtoErr('bad_request', `a recording is larger than ${VOICE_LIMITS.audio / MB} MB`);
          const mediaType = (q.mediaType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
          if (!AUDIO_TYPE.test(mediaType)) throw new ProtoErr('bad_request', 'mediaType must be an audio type');
          if (q.language !== undefined && !/^[a-z]{2}$/.test(q.language)) throw new ProtoErr('bad_request', 'language must be two letters');
          if (!status().ready) throw new ProtoErr('unavailable', 'speech to text is not set up');
          // a client records one thing at a time: a new recording replaces the one it gave up on
          for (const old of [...pending.values()]) if (old.client === client.id) drop(old.id);
          makeRoom();
          p = {
            id: randomBytes(12).toString('hex'),
            client: client.id,
            size: q.size,
            mediaType,
            language: q.language ?? null,
            parts: [],
            received: 0,
            at: Date.now(),
          };
          pending.set(p.id, p);
        } else {
          const found = pending.get(q.id);
          if (!found || found.client !== client.id) throw new ProtoErr('not_found', `unknown recording ${q.id}`);
          if (q.offset !== found.received) throw new ProtoErr('conflict', `the next chunk starts at ${found.received}`);
          p = found;
        }
        if (p.received + chunk.length > p.size) {
          drop(p.id);
          throw new ProtoErr('bad_request', 'the recording is larger than the size given');
        }
        p.parts.push(chunk);
        p.received += chunk.length;
        p.at = Date.now();
        if (p.received < p.size) return { id: p.id, received: p.received, text: null };
        drop(p.id);
        const text = await transcribe(p, Buffer.concat(p.parts));
        return { id: p.id, received: p.received, text };
      },
    });

    // live dictation: one helper per stream, the text goes to the client that feeds it
    const lives = new Map<string, LiveStream>();
    const endLive = (l: LiveStream, error?: string) => {
      if (l.closed) return;
      l.closed = true;
      if (l.idle) clearTimeout(l.idle);
      lives.delete(l.id);
      l.stream?.close();
      if (app.clients.has(l.client)) app.emitTo(l.client, 'voice.live', { id: l.id, end: true, ...(error ? { error } : {}) });
    };
    const touch = (l: LiveStream) => {
      if (l.idle) clearTimeout(l.idle);
      l.idle = setTimeout(() => endLive(l), VOICE_LIMITS.liveIdleMs);
      l.idle.unref();
    };
    const liveOf = (id: string, client: Client): LiveStream => {
      const l = lives.get(id);
      if (!l || l.client !== client) throw new ProtoErr('not_found', `unknown live stream ${id}`);
      return l;
    };
    app.bus.on('client.closed', (c: Client) => {
      for (const l of [...lives.values()]) if (l.client === c) endLive(l);
    });
    app.onStop(() => {
      for (const l of [...lives.values()]) endLive(l);
    });
    const liveId = S.str({ minLength: 1, maxLength: 64 });

    app.op('voice.liveStart', {
      scope: 'sessions',
      params: S.obj({ language: S.optStr({ minLength: 2, maxLength: 12 }) }),
      handler: async (q: { language?: string }, { client }) => {
        const speech = app.engines.liveSpeech;
        if (!speech) throw new ProtoErr('unavailable', 'live dictation needs macOS 26 or later on the computer that runs ezAI');
        const asked = q.language ?? (readConfig().language || 'en');
        if (!LIVE_LOCALE.test(asked)) throw new ProtoErr('bad_request', 'language must look like nl or nl-NL');
        // a client dictates one thing at a time: a new stream replaces the one it gave up on
        for (const old of [...lives.values()]) if (old.client === client) endLive(old);
        if (lives.size >= VOICE_LIMITS.liveStreams) throw new ProtoErr('conflict', `${lives.size} live streams already run`);
        const l: LiveStream = {
          id: randomBytes(12).toString('hex'),
          client,
          stream: null,
          closed: false,
          received: 0,
          room: VOICE_LIMITS.liveBurst,
          at: Date.now(),
          idle: null,
        };
        lives.set(l.id, l);
        try {
          const stream = await speech.start(LIVE_REGIONS[asked] ?? asked, (e) => {
            if (l.closed) return;
            if (e.type === 'text') app.emitTo(client, 'voice.live', { id: l.id, text: e.text, final: e.final });
            else if (e.type === 'flushed') app.emitTo(client, 'voice.live', { id: l.id, flushed: true });
            else endLive(l, e.error);
          });
          // stopped, or its client gone, while the recogniser started
          if (l.closed) stream.close();
          else l.stream = stream;
        } catch (e) {
          lives.delete(l.id);
          l.closed = true;
          throw new ProtoErr('unavailable', errText(e));
        }
        if (l.closed) throw new ProtoErr('conflict', 'the live stream was stopped while it started');
        touch(l);
        return { id: l.id };
      },
    });

    app.op('voice.liveAudio', {
      scope: 'sessions',
      params: S.obj({ id: liveId, data: S.str({ minLength: 1, maxLength: Math.ceil(VOICE_LIMITS.liveChunk / 3) * 4 }) }),
      handler: (q: { id: string; data: string }, { client }) => {
        const l = liveOf(q.id, client);
        const pcm = Buffer.from(q.data, 'base64');
        const now = Date.now();
        l.room = Math.min(VOICE_LIMITS.liveBurst, l.room + ((now - l.at) / 1000) * LIVE_RATE) - pcm.length;
        l.at = now;
        l.received += pcm.length;
        if (l.room < 0 || l.received > VOICE_LIMITS.liveAudio) {
          endLive(l, l.room < 0 ? 'audio came in faster than it can be spoken' : undefined);
          if (l.room < 0) throw new ProtoErr('conflict', 'audio came in faster than it can be spoken');
          return {};
        }
        l.stream?.write(pcm);
        touch(l);
        return {};
      },
    });

    app.op('voice.liveFinish', {
      scope: 'sessions',
      params: S.obj({ id: liveId }),
      handler: (q: { id: string }, { client }) => {
        liveOf(q.id, client).stream?.finalize();
        return {};
      },
    });

    app.op('voice.liveStop', {
      scope: 'sessions',
      params: S.obj({ id: liveId }),
      handler: (q: { id: string }, { client }) => {
        const l = lives.get(q.id);
        if (l && l.client === client) endLive(l);
        return {};
      },
    });
  },
};
