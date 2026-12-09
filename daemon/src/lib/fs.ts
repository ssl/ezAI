import { realpathSync, renameSync, writeFileSync } from 'node:fs';

/** Atomic: a reader never sees half a file. */
export function writeAtomic(file: string, text: string, mode?: number): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
  renameSync(tmp, file);
}

/** The real path, or the path itself when it does not exist (yet). */
export function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
