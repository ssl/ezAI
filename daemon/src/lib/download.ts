import { setTimeout as sleep } from 'node:timers/promises';
import { ProtoErr } from '../core/app.ts';
import { errText } from './errors.ts';

const STALL_MS = 60_000;
/** Broken connections in a row, without a byte in between, before the download gives up. */
const TRIES = 5;

/** The bytes of a file, picked up where a broken connection left off. */
export async function* download(url: string, size: number, signal: AbortSignal, onBytes: (n: number) => void): AsyncGenerator<Uint8Array> {
  let at = 0;
  for (let failed = 0; at < size; ) {
    const stall = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(new Error('no data for a minute')), STALL_MS);
    };
    try {
      alive();
      const res = await fetch(url, {
        headers: at ? { range: `bytes=${at}-` } : {},
        credentials: 'omit',
        signal: AbortSignal.any([signal, stall.signal]),
      });
      if (!res.body || res.status !== (at ? 206 : 200)) throw new Error(`the download answered ${res.status}`);
      for await (const chunk of res.body) {
        alive();
        failed = 0;
        at += chunk.length;
        if (at > size) throw new ProtoErr('unavailable', 'the download is larger than the model');
        onBytes(at);
        yield chunk;
      }
      if (at < size) throw new Error('the connection ended early');
    } catch (e) {
      if (signal.aborted || e instanceof ProtoErr) throw e;
      if (++failed >= TRIES) throw new ProtoErr('unavailable', `Hugging Face: ${errText(e)}`);
      await sleep(500 * 2 ** failed, undefined, { signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
