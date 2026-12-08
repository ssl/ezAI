// The CLI's side of desktop/listener.cjs: the token goes only to a daemon port held by this OS user.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PACKAGE_ROOT } from './package.ts';

const shared = createRequire(join(PACKAGE_ROOT, 'package.json'))('./desktop/listener.cjs') as {
  tokenRefusal(url: string): Promise<string | null>;
};

/** Why the token must not be sent to `url`, or null when the listener there belongs to this user. */
export const tokenRefusal = (url: string): Promise<string | null> => shared.tokenRefusal(url);
