// Stand-in for stable-diffusion.cpp's `sd-server`: the job API on a unix socket. A picture is a plain PNG of the size asked for,
// lighter when it was made from another. `[fail]` in the prompt fails, `[slow]` stays at its first step until it is cancelled,
// `[crash]` ends the process. Every job is appended to `requests.ndjson` beside the model directory.
import { appendFileSync, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const args = process.argv.slice(2);
const at = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
const socket = at('--listen-ip');
const models = at('--model-dir');

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b: Buffer) => (b.reduce((c, x) => (crcTable[(c ^ x) & 255] ?? 0) ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;
function png(width: number, height: number, grey: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  const row = Buffer.alloc(width + 1, grey);
  row[0] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

interface Job {
  prompt: string;
  width: number;
  height: number;
  edited: boolean;
  polls: number;
  cancelled: boolean;
}
const jobs = new Map<string, Job>();
const STEPS = 4;

createServer((req, res) => {
  let body = '';
  req.on('data', (d) => {
    body += d;
  });
  req.on('end', () => {
    const url = req.url ?? '';
    const json = (code: number, o: object) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url === '/sdcpp/v1/models/status') return json(200, { status: 'empty' });
    if (url === '/sdcpp/v1/models/refresh') return json(200, { errors: [] });
    if (url === '/sdcpp/v1/img_gen') {
      const q = JSON.parse(body);
      const files: string[] = Object.values(q.model.models);
      const missing = files.find((f) => !existsSync(join(models, f)) || !statSync(join(models, f)).size);
      if (missing) return json(400, { error: 'invalid_model_config', message: `unknown file ${missing}` });
      if (q.prompt.includes('[crash]')) {
        console.error('ggml_metal: out of memory');
        process.exit(3);
      }
      const { ref_images, ...told } = q;
      appendFileSync(join(models, '..', 'requests.ndjson'), `${JSON.stringify({ ...told, refs: ref_images?.length ?? 0 })}\n`);
      const id = `job_${jobs.size + 1}`;
      jobs.set(id, { prompt: q.prompt, width: q.width, height: q.height, edited: !!ref_images?.length, polls: 0, cancelled: false });
      return json(202, { id, status: 'queued' });
    }
    const [, id = '', cancel] = /^\/sdcpp\/v1\/jobs\/(\w+)(\/cancel)?$/.exec(url) ?? [];
    const job = jobs.get(id);
    if (!job) return json(404, { error: 'not_found' });
    if (cancel) {
      job.cancelled = true;
      return json(200, { id, status: 'generating', cancel_requested: true });
    }
    if (job.cancelled) return json(200, { id, status: 'cancelled', error: { code: 'cancelled', message: 'job cancelled by client' } });
    const step = job.prompt.includes('[slow]') ? Math.min(1, job.polls++) : job.polls++;
    if (step === 0)
      return json(200, { id, status: 'generating', progress: { stage: 'conditioning', completed: null, total: null, unit: null } });
    if (step === 2 && job.prompt.includes('[fail]'))
      return json(200, { id, status: 'failed', error: { code: 'generation_failed', message: 'generate_image returned empty results' } });
    if (step < STEPS)
      return json(200, {
        id,
        status: 'generating',
        progress: { stage: 'sampling', completed: step, total: STEPS, unit: 'steps' },
        preview: { b64_json: png(16, 16, 40 * step).toString('base64') },
      });
    const image = png(job.width, job.height, job.edited ? 200 : 90).toString('base64');
    return json(200, { id, status: 'completed', result: { output_format: 'webp', images: [{ index: 0, b64_json: image }] } });
  });
}).listen(socket);
