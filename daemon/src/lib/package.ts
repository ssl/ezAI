import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord } from './guards.ts';

/** Found by walking up, because the source tree and the build output sit at different depths. */
function findPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new Error('package.json of ezAI not found above the daemon code');
    dir = up;
  }
}

/** The ezAI folder: holds package.json, web/ and desktop/. */
export const PACKAGE_ROOT = findPackageRoot();

function readVersion(): string {
  const pkg: unknown = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  if (!isRecord(pkg) || typeof pkg.version !== 'string') throw new Error('package.json has no version');
  return pkg.version;
}

/** The version in package.json, the only place it is written down. */
export const PACKAGE_VERSION = readVersion();
