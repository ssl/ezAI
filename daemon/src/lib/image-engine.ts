// stable-diffusion.cpp's `sd-server`: started when a picture is asked for, reached over a unix socket only this user can open.
import { type ChildProcess, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ProtoErr } from '../core/app.ts';
import { isRecord, num, str } from './guards.ts';
import { execRun } from './run.ts';
import { unzipFlat } from './unzip.ts';
import { downloadModel } from './whisper.ts';

export interface EngineBuild {
  url: string;
  size: number;
  sha256: string;
}
export const IMAGE_ENGINE_VERSION = 'master-1339-75c49f8';
const RELEASE = `https://github.com/leejet/stable-diffusion.cpp/releases/download/${IMAGE_ENGINE_VERSION}/sd-master-75c49f8-bin-`;
const BUILDS = {
  mac: {
    url: `${RELEASE}Darwin-macOS-26.7.3-arm64.zip`,
    size: 49_971_355,
    sha256: 'd6f85fd373d21e0105792248a3ef4dda2ab15e14222c7ff245c9cdcf2e6754ce',
  },
  vulkan: {
    url: `${RELEASE}Linux-Ubuntu-24.04-x86_64-vulkan.zip`,
    size: 40_655_466,
    sha256: '4e9da9028433ac046fcadcd5928ed004845ae1a2624660f085264b361c9b6974',
  },
  cpu: {
    url: `${RELEASE}Linux-Ubuntu-24.04-x86_64.zip`,
    size: 35_501_937,
    sha256: 'cdae08920db83e1ad5ea5cfc3c2ebb83b62640142a4b0344e4bf60ce8cce12c3',
  },
} satisfies Record<string, EngineBuild>;
const VULKAN = ['/usr/lib/x86_64-linux-gnu', '/usr/lib64', '/usr/lib'].map((d) => `${d}/libvulkan.so.1`);

/** The build for a computer; null when there is none (the Mac build needs macOS 26, which is Darwin 25). */
export function engineBuild(
  platform: string,
  arch: string,
  release: string,
  vulkan = VULKAN.some((f) => existsSync(f)),
): EngineBuild | null {
  if (platform === 'darwin') return arch === 'arm64' && Number.parseInt(release, 10) >= 25 ? BUILDS.mac : null;
  if (platform === 'linux' && arch === 'x64') return vulkan ? BUILDS.vulkan : BUILDS.cpu;
  return null;
}

const SERVER = 'sd-server';
/** `EZAI_SD_SERVER` when set (tests, an own build), else the downloaded one. */
export function engineBin(dir: string): string | null {
  const given = process.env.EZAI_SD_SERVER;
  const file = given || join(dir, IMAGE_ENGINE_VERSION, SERVER);
  try {
    accessSync(file, constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

export async function installEngine(build: EngineBuild, dir: string, signal: AbortSignal, onProgress: (n: number) => void): Promise<void> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const zip = join(dir, 'engine.zip');
  const fresh = mkdtempSync(join(dir, 'new-'));
  try {
    await downloadModel(build.url, zip, build, signal, onProgress);
    await unzipFlat(zip, fresh, (name) => name === SERVER || /\.(dylib|so|txt)(\.[\d.]+)?$/.test(name));
    signal.throwIfAborted();
    const target = join(dir, IMAGE_ENGINE_VERSION);
    rmSync(target, { recursive: true, force: true });
    renameSync(fresh, target);
  } finally {
    rmSync(zip, { force: true });
    rmSync(fresh, { recursive: true, force: true });
  }
}

export interface DrawRequest {
  recipe: string;
  /** Slot → id of the file under the model directory. */
  files: Record<string, string>;
  prompt: string;
  width: number;
  height: number;
  seed: number;
  /** The picture to change. */
  source?: Buffer;
}
export interface DrawProgress {
  stage: string;
  step?: number;
  steps?: number;
  preview?: string;
}

/** Seconds without work after which the engine drops the model from memory. */
const KEEP_MODEL_S = 120;
const STOP_AFTER_MS = 10 * 60_000;
const POLL_MS = 400;
const START_MS = 30_000;
const ANSWER_BYTES = 96 * 1024 * 1024;

export class ImageEngine {
  private child: ChildProcess | null = null;
  private starting: Promise<string> | null = null;
  private socketDir = '';
  private idle: NodeJS.Timeout | null = null;
  private busy = 0;
  private tail = '';
  private bin: () => string | null;
  private models: string;
  private pidFile: string;

  constructor(o: { bin: () => string | null; models: string; pidFile: string }) {
    this.bin = o.bin;
    this.models = o.models;
    this.pidFile = o.pidFile;
  }

  /** Ends an engine that a killed daemon left behind. */
  async sweep(): Promise<void> {
    let pid = 0;
    try {
      pid = Number(readFileSync(this.pidFile, 'utf8'));
    } catch {}
    rmSync(this.pidFile, { force: true });
    if (!Number.isSafeInteger(pid) || pid <= 1) return;
    const { stdout } = await execRun('ps', ['-o', 'args=', '-p', String(pid)]);
    if (!stdout.includes(this.models)) return;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }

  private async launch(): Promise<string> {
    const bin = this.bin();
    if (!bin) throw new ProtoErr('unavailable', 'the image engine is not installed');
    mkdirSync(this.models, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(tmpdir(), 'ezai-img-'));
    const socket = join(dir, 's.sock');
    this.tail = '';
    const child = spawn(
      bin,
      [
        ...['--listen-ip', socket, '--model-dir', this.models, '--weight-residency-ttl', String(KEEP_MODEL_S)],
        ...['--output-dir', dir, '--dgl-dir', dir, '--no-media-view', '--log-level', 'warn'],
      ],
      { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir } },
    );
    this.child = child;
    this.socketDir = dir;
    const keep = (d: Buffer) => {
      this.tail = (this.tail + d).slice(-2000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const gone = () => {
      rmSync(dir, { recursive: true, force: true });
      if (this.child !== child) return;
      this.child = null;
      this.starting = null;
      rmSync(this.pidFile, { force: true });
    };
    child.on('error', (e) => {
      this.tail = e.message;
      gone();
    });
    child.on('close', gone);
    if (child.pid) writeFileSync(this.pidFile, String(child.pid), { mode: 0o600 });
    for (const until = Date.now() + START_MS; Date.now() < until; await sleep(50)) {
      if (this.child !== child) throw new ProtoErr('unavailable', `the image engine did not start: ${this.lastLine()}`);
      if (!existsSync(socket)) continue;
      try {
        await call(socket, 'GET', '/sdcpp/v1/models/status');
        return socket;
      } catch {}
    }
    child.kill('SIGKILL');
    throw new ProtoErr('unavailable', 'the image engine did not answer');
  }

  private lastLine(): string {
    return this.tail.trim().split(/\r?\n/).at(-1)?.slice(0, 300) || 'it stopped';
  }

  private socket(): Promise<string> {
    if (!this.starting) {
      const p = this.launch();
      this.starting = p;
      p.catch(() => {
        if (this.starting === p) this.starting = null;
      });
    }
    return this.starting;
  }

  /** The picture as WebP. An abort stops the engine at its next step. */
  async draw(r: DrawRequest, signal: AbortSignal, onProgress: (p: DrawProgress) => void): Promise<Buffer> {
    this.busy++;
    if (this.idle) clearTimeout(this.idle);
    try {
      const socket = await this.socket();
      signal.throwIfAborted();
      // a model that was just downloaded is not in its list yet
      await call(socket, 'POST', '/sdcpp/v1/models/refresh');
      const made = await call(socket, 'POST', '/sdcpp/v1/img_gen', {
        prompt: r.prompt,
        width: r.width,
        height: r.height,
        seed: r.seed,
        model: { recipe: r.recipe, models: r.files },
        ...(r.source ? { ref_images: [r.source.toString('base64')] } : {}),
        output_format: 'webp',
        output_compression: 95,
        embed_image_metadata: false,
        preview: 'proj',
      });
      const id = str(made.id);
      if (!id || !/^[\w-]{1,100}$/.test(id)) throw new ProtoErr('unavailable', 'the image engine answered with something else');
      let told = false;
      for (;;) {
        if (signal.aborted && !told) {
          told = true;
          await call(socket, 'POST', `/sdcpp/v1/jobs/${id}/cancel`);
        }
        const job = await call(socket, 'GET', `/sdcpp/v1/jobs/${id}`);
        if (job.status === 'completed') {
          signal.throwIfAborted();
          const images = isRecord(job.result) ? job.result.images : null;
          const first: unknown = Array.isArray(images) ? images[0] : null;
          const data = isRecord(first) ? str(first.b64_json) : undefined;
          if (!data) throw new ProtoErr('unavailable', 'the image engine gave no picture');
          return Buffer.from(data, 'base64');
        }
        if (job.status === 'cancelled') throw new ProtoErr('conflict', 'cancelled');
        if (job.status === 'failed') {
          const why = isRecord(job.error) ? str(job.error.message) : undefined;
          throw new ProtoErr('unavailable', why?.slice(0, 300) ?? 'the image engine failed');
        }
        const p = isRecord(job.progress) ? job.progress : {};
        const preview = isRecord(job.preview) ? str(job.preview.b64_json) : undefined;
        const steps = p.unit === 'steps' ? num(p.total) : undefined;
        onProgress({
          stage: str(p.stage) ?? '',
          ...(steps ? { step: num(p.completed) ?? 0, steps } : {}),
          ...(preview ? { preview } : {}),
        });
        await sleep(POLL_MS);
      }
    } catch (e) {
      if (signal.aborted) throw new ProtoErr('conflict', 'cancelled');
      if (e instanceof ProtoErr) throw e;
      // a broken connection comes just before the news that the process ended, and its last words say why
      const child = this.child;
      if (child) await Promise.race([new Promise((r) => child.once('close', r)), sleep(1000)]);
      throw new ProtoErr('unavailable', this.child ? 'the image engine did not answer' : `the image engine stopped: ${this.lastLine()}`);
    } finally {
      if (--this.busy === 0) {
        this.idle = setTimeout(() => void this.stop(), STOP_AFTER_MS);
        this.idle.unref();
      }
    }
  }

  async stop(): Promise<void> {
    if (this.idle) clearTimeout(this.idle);
    const child = this.child;
    if (!child) return;
    const closed = new Promise((r) => child.once('close', r));
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
    await closed;
    clearTimeout(kill);
    rmSync(this.socketDir, { recursive: true, force: true });
  }
}

function call(socketPath: string, method: string, path: string, body?: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: { host: 'localhost', 'content-type': 'application/json' } }, (res) => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (d: Buffer) => {
        size += d.length;
        if (size > ANSWER_BYTES) return void req.destroy(new Error('the answer is too big'));
        parts.push(d);
      });
      res.on('error', reject);
      res.on('end', () => {
        let answer: unknown = null;
        try {
          answer = JSON.parse(Buffer.concat(parts).toString('utf8'));
        } catch {}
        if (!isRecord(answer)) return reject(new Error('not JSON'));
        if ((res.statusCode ?? 500) < 300) return resolve(answer);
        reject(
          new ProtoErr(
            'unavailable',
            (str(answer.message) ?? str(answer.error) ?? `the image engine answered ${res.statusCode}`).slice(0, 300),
          ),
        );
      });
    });
    req.setTimeout(60_000, () => req.destroy(new Error('no answer in time')));
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}
