import { sep } from 'node:path';

/** Purely lexical: both paths must already be absolute and normalised (realpath them first when symlinks matter). */
export function isWithin(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
