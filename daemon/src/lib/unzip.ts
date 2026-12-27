import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';

const inflate = promisify(inflateRaw);
const END = 0x06054b50;
const ENTRY = 0x02014b50;

/**
 * Writes the files at the top of a zip into `dir`, mode 700. Meant for an archive whose hash was checked: anything but plain
 * files with plain names is an error.
 */
export async function unzipFlat(zip: string, dir: string, wanted: (name: string) => boolean): Promise<string[]> {
  const f = await open(zip, 'r');
  try {
    const read = async (at: number, size: number) => {
      const b = Buffer.alloc(size);
      const { bytesRead } = await f.read(b, 0, size, at);
      if (bytesRead !== size) throw new Error('the archive is cut short');
      return b;
    };
    const { size } = await f.stat();
    const tail = await read(Math.max(0, size - 65_557), Math.min(size, 65_557));
    let end = tail.length - 22;
    while (end >= 0 && tail.readUInt32LE(end) !== END) end--;
    if (end < 0) throw new Error('not a zip archive');
    const count = tail.readUInt16LE(end + 10);
    const directory = await read(tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12));
    const out: string[] = [];
    for (let i = 0, at = 0; i < count; i++) {
      if (directory.readUInt32LE(at) !== ENTRY) throw new Error('the archive is damaged');
      const method = directory.readUInt16LE(at + 10);
      const packed = directory.readUInt32LE(at + 20);
      const full = directory.readUInt32LE(at + 24);
      const nameLength = directory.readUInt16LE(at + 28);
      const local = directory.readUInt32LE(at + 42);
      const name = directory.toString('utf8', at + 46, at + 46 + nameLength);
      at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
      if (!wanted(name)) continue;
      if (!/^[\w][\w.+-]*$/.test(name) || (method !== 0 && method !== 8))
        throw new Error(`the archive holds something unexpected: ${name}`);
      const head = await read(local, 30);
      const body = await read(local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), packed);
      const data = method === 8 ? await inflate(body, { maxOutputLength: full || 1 }) : body;
      if (data.length !== full) throw new Error(`the archive is damaged at ${name}`);
      await writeFile(join(dir, name), data, { mode: 0o700, flag: 'wx' });
      out.push(name);
    }
    return out;
  } finally {
    await f.close();
  }
}
