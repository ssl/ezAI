// Pictures made on this computer: the engine and its models (downloads), the queue of pictures to make, and the ones that are there.
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ImageData, ImageJob, ImageModel, ImageStatus, Picture } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { ezaiHome } from '../core/config.ts';
import { migrate, row, rows } from '../core/db.ts';
import { download as resuming } from '../lib/download.ts';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import { ownModel } from '../lib/huggingface.ts';
import { type EngineBuild, engineBin, engineBuild, ImageEngine, installEngine } from '../lib/image-engine.ts';
import { fileId, fileUrl, type ImageFamily, type ImageFile, type OwnImageModel, SLOT_FOLDER } from '../lib/image-models.ts';
import { drawSize, imageInfo } from '../lib/image-size.ts';
import { fitOf, freeSpace } from '../lib/model-store.ts';
import { isWithin } from '../lib/paths.ts';
import { downloadModel } from '../lib/whisper.ts';
import type { ToolResult } from '../sessions/browser-tools.ts';
import { IMAGE_TOOLS, type ImageToolName, imageToolSpecs } from '../sessions/image-tools.ts';

export interface ImagesService {
  /** Claude's code sessions get the tools: a model is there and the user did not switch them off. */
  enabled(): boolean;
  callTool(sid: string, name: string, args: unknown): Promise<ToolResult>;
  /** The tools change nothing of the user's: they run without asking. */
  autoAllowed: string[];
}

const MB = 1024 * 1024;
const LIMITS = { queue: 8, source: 5 * MB, page: 24, own: 50 } as const;
const PROMPT = S.str({ minLength: 1, maxLength: 4000 });
const SIDE = S.optInt({ minimum: 256, maximum: 1536 });
const ID = S.str({ minLength: 1, maxLength: 64 });
const PICTURE_ID = /^[0-9a-f]{24}$/;

interface ImagesConfig {
  model: string | null;
  sessions: boolean;
  own: OwnImageModel[];
}
interface Runnable {
  id: string;
  family: ImageFamily;
  files: ImageFile[];
  own?: OwnImageModel;
}
interface PictureRow {
  id: string;
  prompt: string;
  model: string;
  width: number;
  height: number;
  edited: number;
  seconds: number;
  created_at: string;
}
interface MakeParams {
  prompt: string;
  model?: string;
  width?: number;
  height?: number;
  seed?: number;
  /** A picture that is there. */
  from?: string;
  /** Or one the client sends, in base64. */
  source?: string;
}
interface Work {
  job: ImageJob;
  ctl: AbortController;
  ended: Promise<Picture>;
  /** Tells the end once. */
  settle(change: Partial<ImageJob>): void;
}

function readOwn(v: unknown): OwnImageModel | null {
  if (!isRecord(v) || !isRecord(v.main)) return null;
  const m = v.main;
  const ok =
    typeof v.id === 'string' &&
    typeof v.family === 'string' &&
    typeof v.license === 'string' &&
    m.slot === 'diffusion_model' &&
    [m.repo, m.rev, m.file, m.sha256].every((x) => typeof x === 'string') &&
    typeof m.size === 'number';
  return ok ? (v as unknown as OwnImageModel) : null;
}

export const imagesModule: Module = {
  name: 'images',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'images_001',
        sql: `CREATE TABLE pictures (id TEXT PRIMARY KEY, prompt TEXT NOT NULL, model TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
          edited INTEGER NOT NULL, seconds REAL NOT NULL, created_at TEXT NOT NULL);
          CREATE INDEX pictures_created ON pictures (created_at DESC, id DESC);`,
      },
    ]);
    const dir = join(ezaiHome(), 'images');
    const engineDir = join(dir, 'engine');
    const modelsDir = join(dir, 'models');
    const picturesDir = join(dir, 'pictures');
    const pictureFile = (id: string) => join(picturesDir, `${id}.webp`);
    const { families, hub } = app.engines.images;
    const build = (): EngineBuild | null =>
      app.engines.images.build === undefined ? engineBuild(process.platform, process.arch, release()) : app.engines.images.build;
    const bin = () => engineBin(engineDir);
    const engine = new ImageEngine({ bin, models: modelsDir, pidFile: join(dir, 'engine.pid') });
    app.onStart(() => engine.sweep());

    // what a stopped daemon was downloading starts over
    for (const folder of Object.values(SLOT_FOLDER)) {
      const at = join(modelsDir, folder);
      if (existsSync(at)) for (const f of readdirSync(at)) if (f.endsWith('.part')) rmSync(join(at, f), { force: true });
    }

    // settings
    const readConfig = (): ImagesConfig => {
      const found = row<{ value: string }>(app.db, "SELECT value FROM kv WHERE key = 'images'");
      let v: unknown = null;
      try {
        v = found ? JSON.parse(found.value) : null;
      } catch {}
      if (!isRecord(v)) return { model: null, sessions: true, own: [] };
      return {
        model: typeof v.model === 'string' ? v.model : null,
        sessions: v.sessions !== false,
        own: Array.isArray(v.own) ? v.own.flatMap((o) => readOwn(o) ?? []) : [],
      };
    };
    let config = readConfig();
    const writeConfig = (c: ImagesConfig) => {
      config = c;
      app.db
        .prepare(
          "INSERT INTO kv (key, value, updated_at) VALUES ('images', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .run(JSON.stringify(c), new Date().toISOString());
    };

    // models
    const runnable = (): Runnable[] => [
      ...families.map((family) => ({ id: family.id, family, files: family.files })),
      ...config.own.flatMap((own) => {
        const family = families.find((f) => f.id === own.family);
        return family ? [{ id: own.id, family, own, files: family.files.map((f) => (f.slot === 'diffusion_model' ? own.main : f)) }] : [];
      }),
    ];
    const fileAt = (f: ImageFile) => join(modelsDir, fileId(f));
    const complete = (m: Runnable) => m.files.every((f) => existsSync(fileAt(f)));
    const installed = (m: Runnable) => bin() !== null && complete(m);
    const sizeOf = (files: ImageFile[]) => files.reduce((n, f) => n + f.size, 0);
    const nameOf = (m: Runnable) => (m.own ? (m.own.main.file.split('/').at(-1) ?? '').replace(/\.gguf$/i, '') : m.family.name);
    const mainOf = (m: Runnable) => {
      const f = m.files.find((x) => x.slot === 'diffusion_model');
      return f ? `${f.repo}/${f.file}` : '';
    };
    const byId = (id: string): Runnable => {
      const m = runnable().find((x) => x.id === id);
      if (!m) throw new ProtoErr('not_found', `unknown image model ${id}`);
      return m;
    };
    const current = (): Runnable | null => {
      const ready = runnable().filter(installed);
      return ready.find((m) => m.id === config.model) ?? ready[0] ?? null;
    };

    let download: { id: string; received: number; total: number; ctl: AbortController; ended: Promise<void> } | null = null;
    let downloadError: string | null = null;
    const status = async (): Promise<ImageStatus> => {
      const hw = await app.engines.hardware();
      const models = runnable().map(
        (m): ImageModel => ({
          id: m.id,
          name: nameOf(m),
          license: m.own?.license ?? m.family.license,
          licenseUrl: m.own ? `https://huggingface.co/${m.own.main.repo}` : m.family.licenseUrl,
          edits: m.family.edits,
          size: sizeOf(m.files),
          fit: installed(m) ? fitOf({ size: sizeOf(m.files) }, { ...hw, diskFree: null }) : fitOf({ size: sizeOf(m.files) }, hw),
          installed: installed(m),
          main: mainOf(m),
        }),
      );
      return {
        engine: bin() ? 'ready' : build() ? 'missing' : 'unsupported',
        model: current()?.id ?? null,
        models,
        download: download ? { id: download.id, received: download.received, total: download.total } : null,
        error: downloadError,
        sessions: config.sessions,
      };
    };
    const changed = async () => {
      const s = await status();
      app.emit('images.updated', { status: s }, 'models');
      return s;
    };

    const install = async (m: Runnable) => {
      if (download) throw new ProtoErr('conflict', 'another image model is downloading');
      const engineFor = bin() ? null : build();
      if (!bin() && !engineFor) throw new ProtoErr('unavailable', 'there is no image engine for this computer');
      const missing = m.files.filter((f) => !existsSync(fileAt(f)));
      const total = sizeOf(missing) + (engineFor?.size ?? 0);
      const d = { id: m.id, received: 0, total, ctl: new AbortController(), ended: Promise.resolve() };
      download = d;
      downloadError = null;
      let last = 0;
      const progress = (base: number) => (n: number) => {
        d.received = base + n;
        if (Date.now() - last < 200) return;
        last = Date.now();
        void changed();
      };
      d.ended = (async () => {
        const free = await freeSpace(dir);
        if (free !== null && total > free) throw new Error('there is not enough free space');
        let done = 0;
        if (engineFor) {
          await installEngine(engineFor, engineDir, d.ctl.signal, progress(0));
          done += engineFor.size;
        }
        for (const f of missing) {
          const dest = fileAt(f);
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
          const url = fileUrl(hub, f);
          await downloadModel(
            url,
            dest,
            f,
            d.ctl.signal,
            progress(done),
            resuming(url, f.size, d.ctl.signal, () => {}),
          );
          done += f.size;
        }
        // the first model is the one that is used, a later one waits to be chosen
        if (!config.model) writeConfig({ ...config, model: m.id });
      })()
        .catch((e: unknown) => {
          if (d.ctl.signal.aborted) return;
          downloadError = errText(e);
          app.log.warn('an image model download failed', { model: m.id, error: downloadError });
        })
        .finally(() => {
          // a variant that did not arrive does not stay in the list
          if (m.own && !complete(m)) writeConfig({ ...config, own: config.own.filter((o) => o.id !== m.id) });
          download = null;
          void changed();
        });
      return changed();
    };

    app.op('images.status', { scope: 'models', handler: status });
    app.op('images.install', {
      scope: 'models',
      params: S.obj({ id: ID }),
      audit: (p: { id: string }) => `install ${p.id}`,
      handler: (p: { id: string }) => install(byId(p.id)),
    });
    app.op('images.add', {
      scope: 'models',
      params: S.obj({ repo: S.str({ minLength: 3, maxLength: 200 }), file: S.str({ minLength: 1, maxLength: 300 }) }),
      audit: (p: { repo: string; file: string }) => `add ${p.repo} ${p.file}`,
      handler: async (p: { repo: string; file: string }) => {
        const own = await ownModel({ url: hub, families }, p.repo, p.file);
        const known = runnable().find((m) => m.files.some((f) => f.sha256 === own.main.sha256));
        if (!known) {
          if (config.own.length >= LIMITS.own) throw new ProtoErr('limit_reached', `${LIMITS.own} models were added already`);
          if (download) throw new ProtoErr('conflict', 'another image model is downloading');
          writeConfig({ ...config, own: [...config.own, own] });
        }
        return install(byId(known?.id ?? own.id));
      },
    });
    app.op('images.stopInstall', {
      scope: 'models',
      handler: async () => {
        const d = download;
        d?.ctl.abort();
        await d?.ended;
        return changed();
      },
    });
    app.op('images.remove', {
      scope: 'models',
      params: S.obj({ id: ID }),
      audit: (p: { id: string }) => `remove ${p.id}`,
      handler: async (p: { id: string }) => {
        const m = byId(p.id);
        if (download?.id === m.id) throw new ProtoErr('conflict', `${nameOf(m)} is downloading`);
        if (work.size) throw new ProtoErr('conflict', 'a picture is being made');
        // the engine may hold the files
        await engine.stop();
        const kept = new Set(
          runnable()
            .filter((x) => x.id !== m.id && (complete(x) || x.id === download?.id))
            .flatMap((x) => x.files.map(fileId)),
        );
        for (const f of m.files) if (!kept.has(fileId(f))) rmSync(fileAt(f), { force: true });
        const own = config.own.filter((o) => o.id !== m.id);
        const next = { ...config, own, model: config.model === m.id ? null : config.model };
        writeConfig(next);
        return changed();
      },
    });
    app.op('images.set', {
      scope: 'models',
      params: S.obj({ model: S.optStr({ minLength: 1, maxLength: 64 }), sessions: S.optBool() }),
      handler: (p: { model?: string; sessions?: boolean }) => {
        if (p.model !== undefined && !installed(byId(p.model))) throw new ProtoErr('bad_request', `${p.model} is not installed`);
        writeConfig({ ...config, ...(p.model ? { model: p.model } : {}), ...(p.sessions === undefined ? {} : { sessions: p.sessions }) });
        return changed();
      },
    });

    // pictures
    const toPicture = (r: PictureRow): Picture => ({
      id: r.id,
      prompt: r.prompt,
      model: r.model,
      width: r.width,
      height: r.height,
      edited: !!r.edited,
      seconds: r.seconds,
      createdAt: r.created_at,
    });
    const readPicture = (id: string): Buffer => {
      try {
        if (PICTURE_ID.test(id)) return readFileSync(pictureFile(id));
      } catch {}
      throw new ProtoErr('not_found', `unknown picture ${id}`);
    };

    /** The jobs not yet done, oldest first; the engine makes one picture at a time. */
    const work = new Map<string, Work>();
    let queue: Promise<unknown> = Promise.resolve();
    const show = (job: ImageJob, change: Partial<ImageJob>) => {
      Object.assign(job, change);
      app.emit('images.job', { ...job }, 'models');
    };

    const draw = async (job: ImageJob, m: Runnable, seed: number, source: Buffer | undefined, signal: AbortSignal): Promise<Picture> => {
      signal.throwIfAborted();
      show(job, { state: 'loading' });
      const began = Date.now();
      const data = await engine.draw(
        {
          recipe: m.family.recipe,
          files: Object.fromEntries(m.files.map((f) => [f.slot, fileId(f)])),
          prompt: job.prompt,
          width: job.width,
          height: job.height,
          seed,
          ...(source ? { source } : {}),
        },
        signal,
        (p) => {
          const state = p.steps ? 'drawing' : p.stage === 'vae_decode' || p.stage === 'encoding' ? 'finishing' : 'loading';
          const step = p.step ?? job.step;
          if (state === job.state && step === job.step && (p.preview === undefined || p.preview === job.preview)) return;
          show(job, { state, ...(p.steps ? { step, steps: p.steps } : {}), ...(p.preview ? { preview: p.preview } : {}) });
        },
      );
      const info = imageInfo(data);
      if (!info) throw new ProtoErr('unavailable', 'the image engine gave no picture');
      mkdirSync(picturesDir, { recursive: true, mode: 0o700 });
      const picture: Picture = {
        id: job.id,
        prompt: job.prompt,
        model: nameOf(m),
        width: info.width,
        height: info.height,
        edited: source !== undefined,
        seconds: Math.round((Date.now() - began) / 100) / 10,
        createdAt: new Date().toISOString(),
      };
      const file = pictureFile(job.id);
      writeFileSync(`${file}.part`, data, { mode: 0o600 });
      renameSync(`${file}.part`, file);
      app.db
        .prepare('INSERT INTO pictures (id, prompt, model, width, height, edited, seconds, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(picture.id, picture.prompt, picture.model, picture.width, picture.height, source ? 1 : 0, picture.seconds, picture.createdAt);
      return picture;
    };

    const start = (p: Omit<MakeParams, 'source'> & { data?: Buffer }): Work => {
      const m = p.model ? byId(p.model) : current();
      if (!m || !installed(m)) throw new ProtoErr('unavailable', 'no image model is installed');
      const prompt = p.prompt.trim();
      if (!prompt) throw new ProtoErr('bad_request', 'a picture needs a description');
      if (work.size >= LIMITS.queue) throw new ProtoErr('limit_reached', `${LIMITS.queue} pictures are waiting already`);
      const source = p.from === undefined ? p.data : readPicture(p.from);
      if (source && !m.family.edits) throw new ProtoErr('bad_request', `${nameOf(m)} cannot change a picture`);
      let size = { width: 1024, height: 1024 };
      if (source) {
        const info = source.length <= LIMITS.source ? imageInfo(source) : null;
        if (!info) throw new ProtoErr('bad_request', 'the picture must be a PNG, JPEG or WebP of at most 5 MB');
        size = drawSize(info.width, info.height);
      }
      const round = (n: number) => Math.round(n / 16) * 16;
      const job: ImageJob = {
        id: randomBytes(12).toString('hex'),
        prompt,
        width: round(p.width ?? size.width),
        height: round(p.height ?? size.height),
        state: 'queued',
      };
      const ctl = new AbortController();
      const ended = queue.then(() => draw(job, m, p.seed ?? randomInt(2 ** 31), source, ctl.signal));
      queue = ended.catch(() => {});
      const settle = (change: Partial<ImageJob>) => {
        if (!work.delete(job.id)) return;
        delete job.preview;
        show(job, change);
      };
      const w = { job, ctl, ended, settle };
      work.set(job.id, w);
      show(job, {});
      ended.then(
        (picture) => settle({ state: 'done', picture }),
        (e: unknown) => settle(ctl.signal.aborted ? { state: 'cancelled' } : { state: 'failed', error: errText(e) }),
      );
      return w;
    };
    app.onStop(async () => {
      download?.ctl.abort();
      for (const w of work.values()) w.ctl.abort();
      await engine.stop();
    });

    app.op('images.make', {
      scope: 'models',
      params: S.obj({
        prompt: PROMPT,
        model: S.optStr({ minLength: 1, maxLength: 64 }),
        width: SIDE,
        height: SIDE,
        seed: S.optInt({ minimum: 0, maximum: 2 ** 31 - 1 }),
        from: S.optStr({ minLength: 1, maxLength: 64 }),
        source: S.optStr({ minLength: 1, maxLength: Math.ceil(LIMITS.source / 3) * 4 }),
      }),
      handler: ({ source, ...p }: MakeParams) => ({
        ...start({ ...p, ...(source === undefined ? {} : { data: Buffer.from(source, 'base64') }) }).job,
      }),
    });
    app.op('images.cancel', {
      scope: 'models',
      params: S.obj({ id: ID }),
      handler: (p: { id: string }) => {
        const w = work.get(p.id);
        if (!w) throw new ProtoErr('not_found', `no picture ${p.id} is being made`);
        w.ctl.abort();
        if (w.job.state === 'queued') w.settle({ state: 'cancelled' });
        return {};
      },
    });
    app.op('images.list', {
      scope: 'models',
      params: S.obj({ before: S.optStr({ minLength: 1, maxLength: 64 }) }),
      handler: (p: { before?: string }) => {
        const at = p.before === undefined ? undefined : row<PictureRow>(app.db, 'SELECT * FROM pictures WHERE id = ?', p.before);
        const found = at
          ? rows<PictureRow>(
              app.db,
              'SELECT * FROM pictures WHERE (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT ?',
              at.created_at,
              at.id,
              LIMITS.page + 1,
            )
          : rows<PictureRow>(app.db, 'SELECT * FROM pictures ORDER BY created_at DESC, id DESC LIMIT ?', LIMITS.page + 1);
        return {
          pictures: found.slice(0, LIMITS.page).map(toPicture),
          jobs: [...work.values()].map((w) => ({ ...w.job })),
          more: found.length > LIMITS.page,
        };
      },
    });
    app.op('images.get', {
      scope: 'models',
      params: S.obj({ id: ID }),
      handler: (p: { id: string }): ImageData => ({ mediaType: 'image/webp', data: readPicture(p.id).toString('base64') }),
    });
    app.op('images.delete', {
      scope: 'models',
      params: S.obj({ id: ID }),
      audit: (p: { id: string }) => `delete ${p.id}`,
      handler: (p: { id: string }) => {
        readPicture(p.id);
        rmSync(pictureFile(p.id), { force: true });
        app.db.prepare('DELETE FROM pictures WHERE id = ?').run(p.id);
        app.emit('images.deleted', { id: p.id }, 'models');
        return {};
      },
    });

    // the tools of Claude's sessions
    const failure = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }], isError: true });
    /** A file the session may look at: in its working folder, or a picture made here. */
    const readSource = (sid: string, path: string): Buffer => {
      const cwd = app.service('sessions').info(sid)?.cwd ?? null;
      if (!cwd && !isAbsolute(path)) throw new Error('give the whole path');
      let real: string;
      try {
        real = realpathSync(resolve(cwd ?? '/', path));
      } catch {
        throw new Error(`there is no file ${path}`);
      }
      const inside = [cwd, picturesDir].some((root) => root && existsSync(root) && isWithin(realpathSync(root), real));
      if (!inside) throw new Error('the picture must be in the working folder, or made by these tools');
      const s = statSync(real);
      if (!s.isFile() || s.size > LIMITS.source) throw new Error('the picture must be a file of at most 5 MB');
      return readFileSync(real);
    };
    const enabled = () => config.sessions && current() !== null;
    app.services.images = {
      enabled,
      autoAllowed: IMAGE_TOOLS,
      async callTool(sid, name, raw) {
        if (!enabled()) return failure('Making pictures is off in ezAI, or no image model is installed.');
        const { z } = await import('zod');
        const specs = imageToolSpecs(z);
        if (!Object.hasOwn(specs, name)) return failure(`unknown picture tool ${name}`);
        const parsed = z.object(specs[name as ImageToolName].shape).safeParse(raw ?? {});
        if (!parsed.success) return failure(`bad arguments: ${parsed.error.message}`);
        const a = parsed.data as { prompt: string; width?: number; height?: number; path?: string };
        try {
          const picture = await start({
            prompt: a.prompt,
            ...(a.width ? { width: a.width } : {}),
            ...(a.height ? { height: a.height } : {}),
            ...(a.path === undefined ? {} : { data: readSource(sid, a.path) }),
          }).ended;
          return {
            content: [
              { type: 'image', data: readPicture(picture.id).toString('base64'), mimeType: 'image/webp' },
              { type: 'text', text: `${pictureFile(picture.id)} (${picture.width}x${picture.height}, ${picture.seconds} s)` },
            ],
          };
        } catch (e) {
          return failure(errText(e));
        }
      },
    };
  },
};
