// node-pty ships spawn-helper without the exec bit when install scripts are restricted.
import { chmodSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

try {
  const root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  const helper = join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
  if (existsSync(helper)) chmodSync(helper, 0o755);
} catch {}
