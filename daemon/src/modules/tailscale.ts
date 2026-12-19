// Settings › Phone access: Tailscale Serve (the tailnet) and Funnel (the internet) in front of this daemon, through the Tailscale CLI.
import type { TailscaleError, TailscaleStatus } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { localUrl, saveConfig } from '../core/config.ts';
import { errText } from '../lib/errors.ts';
import type { RunResult } from '../lib/run.ts';
import {
  failureReason,
  findTailscale,
  findUrl,
  offArgs,
  onArgs,
  parseServeConfig,
  parseStatus,
  type ServeState,
  serveStatusArgs,
  statusArgs,
  type TailscaleRun,
  type TailscaleSelf,
  tailscaleRun,
} from '../lib/tailscale.ts';

interface Want {
  serve: boolean;
  funnel: boolean;
}

/** What the CLI printed, short enough for a message. */
const printed = (r: RunResult): string => `${r.stderr}\n${r.stdout}`.trim().split('\n').slice(-6).join('\n').slice(0, 600);

const fail = (reason: TailscaleError['reason'], message: string, url?: string | null): ProtoErr => {
  const details: TailscaleError = { reason, message, ...(url ? { url } : {}) };
  return new ProtoErr(reason === 'taken' ? 'conflict' : 'unavailable', message, details);
};

const errorOf = (e: unknown): TailscaleError =>
  e instanceof ProtoErr && e.details ? (e.details as TailscaleError) : { reason: 'failed', message: errText(e) };

export const tailscaleModule: Module = {
  name: 'tailscale',
  init(app: App) {
    const run: TailscaleRun = tailscaleRun();
    let lastError: TailscaleError | null = null;
    let busy = 0;
    let stopped = false;
    let queue: Promise<unknown> = Promise.resolve();
    /** One change at a time: the start's re-apply and a click in Settings must not interleave their commands. */
    const serial = <T>(f: () => Promise<T>): Promise<T> => {
      busy++;
      const next = queue.then(f, f).finally(() => busy--);
      queue = next.catch(() => {});
      return next;
    };
    const saved = (): Want => {
      const ts = app.config.tailscale;
      return { serve: ts?.serve === true || ts?.funnel === true, funnel: ts?.funnel === true };
    };
    const port = () => app.port ?? app.config.port;

    /** Keeps `allowedOrigins` on `url`: the entry ezAI added before goes when the name changed or access is off; one the user added stays. */
    const syncOrigin = (url: string | null) => {
      const ts = app.config.tailscale;
      if (!ts) return;
      let changed = false;
      if (ts.origin && ts.origin !== url) {
        const mine = ts.origin;
        app.config.allowedOrigins = app.config.allowedOrigins.filter((o) => o !== mine);
        delete ts.origin;
        changed = true;
      }
      if (url && !app.config.allowedOrigins.includes(url)) {
        app.config.allowedOrigins = [...app.config.allowedOrigins, url];
        ts.origin = url;
        changed = true;
      }
      if (changed) saveConfig(app.config);
    };

    interface Probe {
      bin: string | null;
      self: TailscaleSelf | null;
      serve: ServeState | null;
      problem?: string;
    }
    const probe = async (): Promise<Probe> => {
      const bin = findTailscale();
      if (!bin) return { bin: null, self: null, serve: null };
      const st = await run(bin, statusArgs());
      if (st.code === 127) return { bin: null, self: null, serve: null };
      const self = parseStatus(st.stdout);
      if (!self) return { bin, self: null, serve: null, problem: printed(st) || 'tailscale status gave no answer' };
      if (self.state !== 'Running' || !self.dnsName) return { bin, self, serve: null };
      const sc = await run(bin, serveStatusArgs());
      const serve = sc.code === 0 ? parseServeConfig(sc.stdout, self.dnsName, port()) : null;
      return { bin, self, serve, ...(serve ? {} : { problem: printed(sc) || 'tailscale serve status gave no answer' }) };
    };

    const status = async (): Promise<TailscaleStatus> => {
      const p = await probe();
      const url = p.self?.dnsName ? `https://${p.self.dnsName}` : null;
      // the machine was renamed, or MagicDNS moved it: the origin follows while ezAI serves it
      if (!busy && url && p.serve?.served && saved().serve) syncOrigin(url);
      return {
        installed: p.bin !== null,
        version: p.self?.version ?? null,
        state: p.self?.state ?? null,
        loggedIn: p.self?.state === 'Running',
        online: p.self?.online === true,
        url,
        served: p.serve?.served === true,
        funneled: p.serve?.funneled === true,
        loginUrl: p.self?.authUrl ?? null,
        settings: saved(),
        error: lastError,
      };
    };

    /** Brings Tailscale to `want` with as few commands as it takes; none when it is there already. */
    const apply = async (want: Want): Promise<void> => {
      const p = await probe();
      if (!want.serve) {
        // nothing of ezAI's can be removed without the CLI and the machine's name
        if (p.serve?.served && p.bin) await step(p.bin, offArgs(), null);
        syncOrigin(null);
        return;
      }
      if (!p.bin) throw fail('not_installed', 'Tailscale is not installed');
      if (!p.self) throw fail('failed', p.problem ?? 'Tailscale gave no status');
      if (p.self.state !== 'Running' || !p.self.dnsName) throw fail('logged_out', 'Tailscale is not signed in', p.self.authUrl);
      if (!p.serve) throw fail('failed', p.problem ?? 'Tailscale gave no serve status');
      const url = `https://${p.self.dnsName}`;
      const target = localUrl({ bind: app.config.bind, port: port() });
      const cur = p.serve;
      const atRoot = cur.others.find((o) => o.startsWith('/ ') || o.startsWith('tcp '));
      if (!cur.served && atRoot) throw fail('taken', `${url} already serves ${atRoot}`);
      const steps: string[][] = [];
      if (want.funnel && !cur.funneled) {
        // Funnel opens the whole port, so what else is served there would be on the internet too
        if (cur.others.length) throw fail('taken', `Funnel would also open ${cur.others.join(', ')}`);
        steps.push(onArgs('funnel', target));
      } else if (!want.funnel && !cur.served) steps.push(onArgs('serve', target));
      else if (!want.funnel && cur.funneled) steps.push(offArgs('funnel'), onArgs('serve', target));
      for (const args of steps) await step(p.bin, args, url);
      if (steps.length) {
        const after = await run(p.bin, serveStatusArgs());
        const now = parseServeConfig(after.stdout, p.self.dnsName, port());
        if (!now?.served || now.funneled !== want.funnel) throw fail('failed', 'Tailscale did not take the change');
      }
      syncOrigin(url);
    };
    const step = async (bin: string, args: string[], url: string | null) => {
      const r = await run(bin, args);
      if (r.code === 0) return;
      const text = `${r.stderr}\n${r.stdout}`;
      throw fail(failureReason(text), printed(r) || `tailscale ${args[0]} failed`, findUrl(text, url ? [url] : []));
    };

    const save = (want: Want) => {
      app.config.tailscale = { ...app.config.tailscale, ...want };
      saveConfig(app.config);
    };
    const announce = async () => {
      const s = await status();
      if (!stopped) app.emit('tailscale.updated', { status: s }, 'admin');
      return s;
    };

    app.op('tailscale.status', { scope: 'admin', handler: status });
    app.op('tailscale.set', {
      scope: 'admin',
      params: S.obj({ serve: S.bool(), funnel: S.bool() }),
      audit: (p: Want) => `tailscale serve ${p.serve || p.funnel ? 'on' : 'off'}, funnel ${p.funnel ? 'on' : 'off'}`,
      handler: (p: Want) =>
        serial(async () => {
          const want = { serve: p.serve || p.funnel, funnel: p.funnel };
          // off is kept also when Tailscale could not be asked: nothing turns it back on at the next start
          if (!want.serve) save(want);
          try {
            await apply(want);
            lastError = null;
          } catch (e) {
            lastError = errorOf(e);
            await announce();
            throw e;
          }
          save(want);
          return announce();
        }),
    });

    // after the server listens, so the port is the real one; in the background, a slow tailscaled does not hold up the start
    app.bus.on('server.listening', () => {
      const want = saved();
      if (!want.serve) return;
      serial(() => apply(want))
        .then(
          () => {
            lastError = null;
          },
          (e: unknown) => {
            lastError = errorOf(e);
            if (!stopped) app.log.warn('tailscale: could not turn phone access back on', { ...lastError });
          },
        )
        .then(announce)
        .catch((e: unknown) => app.log.warn('tailscale: status after the start failed', { error: errText(e) }));
    });
    app.onStop(() => {
      stopped = true;
    });
  },
};
