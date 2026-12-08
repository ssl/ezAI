import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { App } from '../../core/app.ts';
import { ProtoErr } from '../../core/app.ts';
import { expandHome, resolvedRoots } from '../../core/config.ts';
import { isWithin } from '../../lib/paths.ts';

function roots(app: App): string[] {
  return resolvedRoots(app.config).map((r) => {
    try {
      return realpathSync(r);
    } catch {
      return r;
    }
  });
}

/** `cwd` defaults to the first root and must lie within fileRoots after realpath. */
export function resolveCwd(app: App, cwd: string | undefined | null, defaultToRoot: boolean): string | null {
  const rs = roots(app);
  if (!cwd && !defaultToRoot) return null;
  const candidate = cwd ? resolve(expandHome(cwd)) : rs[0];
  if (!candidate) throw new ProtoErr('forbidden', 'no file roots configured');
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    if (!rs.some((r) => isWithin(r, candidate))) throw new ProtoErr('forbidden', 'cwd is outside the allowed file roots');
    throw new ProtoErr('not_found', `cwd does not exist: ${candidate}`);
  }
  if (!rs.some((r) => isWithin(r, real))) throw new ProtoErr('forbidden', 'cwd is outside the allowed file roots');
  return real;
}
