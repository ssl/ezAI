import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

/** On a TTY the prompt goes to stderr and the input is not echoed; otherwise the whole of stdin is read. */
export async function readSecret(prompt: string): Promise<string> {
  if (process.stdin.isTTY) {
    const muted = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    process.stderr.write(prompt);
    const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
    const value = await new Promise<string>((resolve) => {
      rl.question('', (a) => resolve(a));
      rl.once('close', () => resolve(''));
    });
    rl.close();
    process.stderr.write('\n');
    return value.trim();
  }
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}
