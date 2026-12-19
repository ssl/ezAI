import { fileURLToPath } from 'node:url';
import { App, consoleLogger, type Logger, type Module, type StopMode } from './core/app.ts';
import { type Config, ensureHome, loadConfig, localUrl } from './core/config.ts';
import { openDb } from './core/db.ts';
import { createSecrets } from './core/secrets.ts';
import { type StartedServer, startServer, type TokenResolver } from './core/server.ts';
import { mainTokenSource, tokenEpoch, toolKeySource, watchMainToken } from './core/token.ts';
import { errText } from './lib/errors.ts';
import { acquireInstanceLock } from './lib/instance-lock.ts';
import { defaultUpdateEnv, headRev, type UpdateEnv } from './lib/updater.ts';
import { MODULES } from './modules/index.ts';
import { defaultEngines, type Engines } from './sessions/engines.ts';

export interface RunningDaemon {
  app: App;
  http: StartedServer;
  token: string;
  url: string;
  /** 'detach' when the daemon is started again right away (see `StopMode`); default 'stop'. */
  stop(mode?: StopMode): Promise<void>;
}

/**
 * Called by the CLI and not by startDaemon, since tests run daemons inside the test process. An unhandled rejection is
 * logged and the daemon keeps serving. An uncaught exception may have left an operation half done, so the daemon stops
 * and exits with 1.
 */
export function installCrashPolicy(opts: {
  log: Logger;
  stop(): Promise<void>;
  exit?: (code: number) => void;
  /** Where the two events come from (tests pass their own emitter). */
  source?: { on(event: 'unhandledRejection' | 'uncaughtException', listener: (e: unknown) => void): unknown };
}): void {
  const { log, source = process, exit = (code) => process.exit(code) } = opts;
  const describe = (e: unknown) => (e instanceof Error && e.stack ? e.stack : errText(e));
  let stopping = false;
  source.on('unhandledRejection', (reason) => {
    log.error('unhandled promise rejection (daemon keeps running)', { error: describe(reason) });
  });
  source.on('uncaughtException', (err) => {
    log.error('uncaught exception, stopping the daemon', { error: describe(err) });
    // a second one while stopping, or a stop that hangs: do not wait for it
    if (stopping) return exit(1);
    stopping = true;
    const giveUp = setTimeout(() => exit(1), 5000);
    giveUp.unref();
    opts
      .stop()
      .catch((e) => log.error('stopping after an uncaught exception failed', { error: describe(e) }))
      .finally(() => {
        clearTimeout(giveUp);
        exit(1);
      });
  });
}

export async function startDaemon(
  opts: {
    config?: Config;
    port?: number;
    logger?: Logger;
    modules?: Module[];
    /** Replaces the given engines (sessions/engines.ts); tests pass scripted ones. */
    engines?: Partial<Engines>;
    /** Replaces how the daemon reaches git, npm and its supervisor; tests pass a scripted `run`. */
    update?: Partial<UpdateEnv>;
    extraTokens?: TokenResolver;
    /** Where the web app's files are served from; tests point it at a copy. */
    webRoot?: string;
    allowNonLoopback?: boolean;
    /** Runs every code session's engine in a process of its own, started with `entry`, so a turn survives a daemon restart. EZAI_SESSION_HOSTS=0 turns it off. */
    sessionHosts?: { entry?: string };
    /** The pid of the supervisor that runs this daemon, noted in the instance lock for `ezai stop`. */
    supervisor?: number;
  } = {},
): Promise<RunningDaemon> {
  const config = opts.config ?? loadConfig();
  if (!['127.0.0.1', '::1', 'localhost'].includes(config.bind) && !opts.allowNonLoopback) {
    throw new Error(
      `refusing to bind to ${config.bind}: ezAI gives shell access. Use a tunnel, or start with --i-know if you really mean it.`,
    );
  }
  // also when the config was handed in: the database, the token and the session sockets live in the home
  const home = ensureHome();
  // before the database is opened: a second daemon on this home must not migrate, recover sessions or reschedule routines
  const lock = acquireInstanceLock(home, { supervisor: opts.supervisor });
  let app: App | null = null;
  let http: StartedServer;
  const currentToken = mainTokenSource();
  try {
    const update = { ...defaultUpdateEnv(), ...opts.update };
    app = new App(config, openDb(), createSecrets(), opts.logger ?? consoleLogger, { ...defaultEngines, ...opts.engines }, update);
    app.toolKey = toolKeySource();
    app.tokenEpoch = () => tokenEpoch(currentToken());
    app.rev = await headRev(update.run, update.root);
    if (opts.sessionHosts && process.env.EZAI_SESSION_HOSTS !== '0')
      // next to this file, as source or as the built .js
      app.sessionHosts = {
        entry:
          opts.sessionHosts.entry ??
          fileURLToPath(new URL(`./host/main${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url)),
      };
    for (const m of opts.modules ?? MODULES) await m.init(app);
    await app.start();
    http = await startServer(app, {
      port: opts.port ?? config.port,
      host: config.bind,
      mainToken: currentToken,
      extraTokens: opts.extraTokens,
      webRoot: opts.webRoot,
    });
  } catch (e) {
    try {
      // what the modules started must not outlive a failed start; 'detach' leaves the session hosts for the next start
      await app?.stop('detach');
      app?.db.close();
    } finally {
      lock.release();
    }
    throw e;
  }
  const running = app;
  const unwatchToken = watchMainToken(() => http.tokenChanged());
  running.port = http.port;
  running.bus.emit('server.listening', http.port);
  const token = currentToken();
  const url = localUrl({ bind: config.bind, port: http.port });
  let stopped: Promise<void> | null = null;
  return {
    app: running,
    http,
    token,
    url,
    stop(mode = 'stop') {
      // a crash and a signal may both ask: the database is closed once
      stopped ??= (async () => {
        try {
          unwatchToken();
          await running.stop(mode);
          await http.close();
          running.db.close();
        } finally {
          lock.release();
        }
      })();
      return stopped;
    },
  };
}
