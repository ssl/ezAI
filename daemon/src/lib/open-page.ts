// `ezai open` hands the browser a file that redirects to the app with the token, so the token is in no process's arguments.
import { randomBytes } from 'node:crypto';
import { readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PREFIX = 'open-';
/** Long enough for a browser that still has to start to read the file. */
const keepMs = () => Number(process.env.EZAI_OPEN_PAGE_MS) || 10_000;

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Writes the page (mode 600, in the private home) and removes it after a while; also removes pages an interrupted run left behind. */
export function openPage(home: string, target: string): { path: string; removed: Promise<void> } {
  const keep = keepMs();
  for (const name of readdirSync(home)) {
    const old = join(home, name);
    if (name.startsWith(PREFIX) && name.endsWith('.html') && Date.now() - statSync(old).mtimeMs > keep) rmSync(old, { force: true });
  }
  const path = join(home, `${PREFIX}${randomBytes(12).toString('hex')}.html`);
  writeFileSync(path, `<!doctype html><meta http-equiv="refresh" content="0;url=${attr(target)}">\n`, { mode: 0o600, flag: 'wx' });
  const removed = new Promise<void>((resolve) =>
    setTimeout(() => {
      rmSync(path, { force: true });
      resolve();
    }, keep),
  );
  return { path, removed };
}
