import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import type { SystemStats, UsageRow } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Module } from '../core/app.ts';
import { migrate, rows } from '../core/db.ts';
import { errText } from '../lib/errors.ts';
import type { UsageData } from '../sessions/runtime.ts';

const cpuTimes = () =>
  os.cpus().reduce(
    (a, c) => {
      const total = c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
      return { idle: a.idle + c.times.idle, total: a.total + total };
    },
    { idle: 0, total: 0 },
  );

/** Memory in use the way the system's own monitor counts it: caches that can be dropped are not "used". */
async function memoryUsed(total: number): Promise<number> {
  try {
    if (process.platform === 'darwin') {
      const out = await new Promise<string>((res, rej) =>
        execFile('/usr/bin/vm_stat', { timeout: 2000 }, (e, so) => (e ? rej(e) : res(so))),
      );
      const page = Number(/page size of (\d+) bytes/.exec(out)?.[1] ?? 4096);
      const pages = (label: string) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(out)?.[1] ?? 0);
      const used = (pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor')) * page;
      if (used > 0 && used <= total) return used;
    } else if (process.platform === 'linux') {
      const avail = Number(/MemAvailable:\s+(\d+) kB/.exec(await readFile('/proc/meminfo', 'utf8'))?.[1] ?? 0) * 1024;
      if (avail > 0 && avail <= total) return total - avail;
    }
  } catch {
    /* fall through to the portable number */
  }
  return total - os.freemem();
}

/** One reading of this machine: processor load over a short window, memory, load average. */
async function systemStats(windowMs = 250): Promise<SystemStats> {
  const a = cpuTimes();
  await new Promise((r) => setTimeout(r, windowMs));
  const b = cpuTimes();
  const span = b.total - a.total;
  const total = os.totalmem();
  return {
    at: new Date().toISOString(),
    cpu: span > 0 ? Math.min(1, Math.max(0, 1 - (b.idle - a.idle) / span)) : 0,
    cores: os.cpus().length,
    load: os.loadavg()[0] ?? 0,
    memTotal: total,
    memUsed: await memoryUsed(total),
    daemonRss: process.memoryUsage().rss,
    host: os.hostname(),
    platform: process.platform,
  };
}

// `at` is UTC; a day is cut at the client's midnight, shifted by the offset that is bound as the first argument
const GROUPS: Record<string, string> = {
  profile: 'profile_id',
  model: 'model',
  day: 'date(at, ?)',
  session: 'session_id',
};

export const usageModule: Module = {
  name: 'usage',
  init(app: App) {
    migrate(app.db, [
      {
        name: 'usage_001',
        sql: `
      CREATE TABLE usage (
        id TEXT PRIMARY KEY, at TEXT NOT NULL, session_id TEXT, profile_id TEXT, model TEXT,
        input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX usage_at ON usage(at);`,
      },
    ]);
    const ins = app.db.prepare(
      'INSERT INTO usage (id, at, session_id, profile_id, model, input, output, cache_read, cache_write) VALUES (?,?,?,?,?,?,?,?,?)',
    );
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);

    app.bus.on('session.usage', (d: UsageData & { sid?: string; profileId?: string; model?: string }) => {
      try {
        ins.run(
          app.newId(),
          new Date().toISOString(),
          d.sid ?? null,
          d.profileId ?? null,
          d.model ?? null,
          n(d.inputTokens),
          n(d.outputTokens),
          n(d.cacheReadTokens),
          n(d.cacheWriteTokens),
        );
      } catch (e) {
        app.log.warn('usage record failed', { error: errText(e) });
      }
    });

    app.op('system.stats', { scope: 'sessions', handler: () => systemStats() });

    app.op('usage.summary', {
      scope: 'sessions',
      params: S.obj({
        from: S.optStr({ maxLength: 40 }),
        to: S.optStr({ maxLength: 40 }),
        groupBy: S.str({ enum: ['profile', 'model', 'day', 'session'] }),
        tzOffset: S.optInt({ minimum: -18 * 60, maximum: 18 * 60 }),
      }),
      handler: ({ from, to, groupBy, tzOffset = 0 }: { from?: string; to?: string; groupBy: string; tzOffset?: number }): UsageRow[] => {
        const where: string[] = [];
        const args: string[] = groupBy === 'day' ? [`${tzOffset >= 0 ? '+' : ''}${tzOffset} minutes`] : [];
        if (from) {
          where.push('at >= ?');
          args.push(from);
        }
        if (to) {
          where.push('at < ?');
          args.push(to);
        }
        const col = GROUPS[groupBy];
        const sql = `SELECT COALESCE(${col}, '') AS k, SUM(input) AS i, SUM(output) AS o, SUM(cache_read) AS cr, SUM(cache_write) AS cw, COUNT(*) AS turns
          FROM usage ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY k ORDER BY ${groupBy === 'day' ? 'k ASC' : '(SUM(input) + SUM(output)) DESC'}`;
        return rows<{ k: string; i: number; o: number; cr: number; cw: number; turns: number }>(app.db, sql, ...args).map((r) => ({
          key: r.k,
          inputTokens: r.i,
          outputTokens: r.o,
          cacheReadTokens: r.cr,
          cacheWriteTokens: r.cw,
          turns: r.turns,
        }));
      },
    });
  },
};
