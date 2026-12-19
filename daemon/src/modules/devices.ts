// Signed-in devices: a phone scans a one-time pairing code and gets a token of its own, which Settings can remove.
import { randomBytes } from 'node:crypto';
import type { Device, PairingCode } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { migrate, row, rows } from '../core/db.ts';
import { hashToken, tokenEquals } from '../core/token.ts';

/** A pairing code works once, within this time. */
export const PAIRING_TTL_MS = 10 * 60 * 1000;
/** Codes open at once; a new one pushes out the oldest. */
const PAIRING_MAX_OPEN = 10;
const DEVICE_TOKEN = /^ezd_([0-9a-f]{16})_([\w-]{43})$/;
const UA_MAX = 300;

interface Row {
  id: string;
  name: string;
  user_agent: string;
  epoch: string;
  hash: string;
  created_at: string;
  last_seen_at: string;
}

export interface DevicesService {
  /** A new pairing code, good once within `PAIRING_TTL_MS`. */
  pair(): PairingCode;
  /** Takes a pairing code: the new device and its token, or null when the code is unknown, used or expired. */
  redeem(code: string, userAgent: string): { id: string; token: string } | null;
  /** The device a token belongs to, noted as seen; null for any other text, a removed device, or one paired before a rotation. */
  signIn(token: string): string | null;
  /** Forgets the devices and the pairing codes of an earlier main token. */
  prune(): void;
}

/** Browser and system from a user agent, e.g. "iPhone Safari"; empty when neither is known. */
export function deviceName(ua: string): string {
  const system = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /CrOS/.test(ua)
          ? 'ChromeOS'
          : /Macintosh|Mac OS X/.test(ua)
            ? 'Mac'
            : /Windows/.test(ua)
              ? 'Windows'
              : /Linux/.test(ua)
                ? 'Linux'
                : '';
  const browser = /Edg(A|iOS)?\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\/|FxiOS\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : '';
  return [system, browser].filter(Boolean).join(' ');
}

export const devicesModule: Module = {
  name: 'devices',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'devices_001',
        sql: 'CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, user_agent TEXT NOT NULL, epoch TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL)',
      },
    ]);
    /** sha256 of a code -> when it expires and the main token it was made under; only the hash is kept, like the device tokens. */
    const codes = new Map<string, { until: number; epoch: string }>();
    const list = (current?: string): Device[] =>
      rows<Row>(app.db, 'SELECT * FROM devices WHERE epoch = ? ORDER BY created_at', app.tokenEpoch()).map((r) => ({
        id: r.id,
        name: r.name,
        userAgent: r.user_agent,
        createdAt: r.created_at,
        lastSeenAt: r.last_seen_at,
        current: r.id === current,
      }));
    /** Each admin client hears the list with its own device marked. */
    const announce = () => {
      for (const c of app.clients) if (c.scopes.has('admin')) app.emitTo(c, 'devices.updated', { devices: list(c.device) });
    };
    const revoked = (ids: string[] | 'all') => app.bus.emit('devices.revoked', ids);

    const service: DevicesService = {
      pair() {
        const now = Date.now();
        for (const [k, { until }] of codes) if (until <= now) codes.delete(k);
        for (const k of codes.keys()) {
          if (codes.size < PAIRING_MAX_OPEN) break;
          codes.delete(k);
        }
        const code = randomBytes(16).toString('base64url');
        codes.set(hashToken(code), { until: now + PAIRING_TTL_MS, epoch: app.tokenEpoch() });
        return { code, expiresAt: new Date(now + PAIRING_TTL_MS).toISOString() };
      },
      redeem(code, userAgent) {
        const key = hashToken(code);
        const made = codes.get(key);
        if (!made) return null;
        codes.delete(key);
        // also before the daemon noticed a rotation: a code of the old token must not make a device under the new one
        if (made.until <= Date.now() || made.epoch !== app.tokenEpoch()) return null;
        const id = randomBytes(8).toString('hex');
        const secret = randomBytes(32).toString('base64url');
        const ua = userAgent.slice(0, UA_MAX);
        const at = new Date().toISOString();
        app.db
          .prepare('INSERT INTO devices (id, name, user_agent, epoch, hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, deviceName(ua), ua, app.tokenEpoch(), hashToken(secret), at, at);
        announce();
        return { id, token: `ezd_${id}_${secret}` };
      },
      signIn(token) {
        const m = DEVICE_TOKEN.exec(token);
        if (!m?.[1] || !m[2]) return null;
        const r = row<Row>(app.db, 'SELECT * FROM devices WHERE id = ?', m[1]);
        if (!r || r.epoch !== app.tokenEpoch() || !tokenEquals(hashToken(m[2]), r.hash)) return null;
        app.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(new Date().toISOString(), r.id);
        return r.id;
      },
      prune() {
        codes.clear();
        if (!app.db.prepare('DELETE FROM devices WHERE epoch != ?').run(app.tokenEpoch()).changes) return;
        revoked('all');
        announce();
      },
    };
    app.services.devices = service;
    // the main token may have been rotated while the daemon was not running
    service.prune();

    app.op('devices.pair', {
      scope: 'admin',
      audit: () => 'pairing code made',
      handler: (_p, { client }) => {
        // a device (a phone that may be stolen) cannot make more of itself: removing it must be enough
        if (client.device || (client.remote && !client.main))
          throw new ProtoErr('forbidden', 'pairing codes are made on this computer or with the access token');
        return service.pair();
      },
    });
    app.op('devices.list', { scope: 'admin', handler: (_p, { client }) => list(client.device) });
    app.op('devices.remove', {
      scope: 'admin',
      params: S.obj({ id: S.str({ minLength: 1, maxLength: 64 }) }),
      audit: (p: { id: string }) => `device ${p.id} removed`,
      handler: (p: { id: string }, { client }) => {
        // a device may sign itself out, never the others: a stolen phone cannot lock the owner's devices out
        if (client.device && p.id !== client.device) throw new ProtoErr('forbidden', 'a device can remove only itself');
        if (!app.db.prepare('DELETE FROM devices WHERE id = ?').run(p.id).changes) throw new ProtoErr('not_found', `no device ${p.id}`);
        revoked([p.id]);
        announce();
        return list(client.device);
      },
    });
  },
};
