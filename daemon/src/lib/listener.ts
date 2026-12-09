// The daemon's side of desktop/listener.cjs: the token goes only to a daemon port held by this OS user, and sessions only to model servers held by it.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PACKAGE_ROOT } from './package.ts';

export type Owner = 'mine' | 'none' | 'foreign';
export interface ListenerIo {
  platform?: string;
  uid?: number;
  /** Other uids that count as one's own. */
  trusted?: number[];
  read?: (file: string) => Promise<string>;
  lsof?: (args: string[]) => Promise<string>;
}

const shared = createRequire(join(PACKAGE_ROOT, 'package.json'))('./desktop/listener.cjs') as {
  tokenRefusal(url: string): Promise<string | null>;
  listenerOwner(url: string, io?: ListenerIo): Promise<Owner | null>;
};

/** Why the token must not be sent to `url`, or null when the listener there belongs to this user. */
export const tokenRefusal = (url: string): Promise<string | null> => shared.tokenRefusal(url);

/** Null on a system where ezAI cannot tell. */
export const listenerOwner = (url: string, io?: ListenerIo): Promise<Owner | null> => shared.listenerOwner(url, io);
