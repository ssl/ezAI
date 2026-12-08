// Where the daemon looks for the programs it starts (claude, codex, agy, ollama, brew).
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

/** Usual install folders; a daemon started by launchd does not have them on its PATH. */
const installDirs = (): string[] => [
  join(homedir(), '.local/bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/home/linuxbrew/.linuxbrew/bin',
];

/** `path` (default: the daemon's own PATH) followed by the usual install folders, each folder once. */
export function searchPath(path: string | undefined = process.env.PATH): string {
  return [...new Set([...(path ?? '').split(delimiter).filter(Boolean), ...installDirs()])].join(delimiter);
}

/** Absolute path of the first executable called `name` in the folders of `path`; null when there is none. */
export function findOnPath(name: string, path: string | undefined): string | null {
  for (const dir of (path ?? '').split(delimiter).filter(Boolean)) {
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      /* next */
    }
  }
  return null;
}
