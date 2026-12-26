#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { StopMode } from './core/app.ts';
import { type Config, ezaiHome, loadConfig, localUrl } from './core/config.ts';
import { mainToken, rotateMainToken } from './core/token.ts';
import { errText } from './lib/errors.ts';
import { isRecord } from './lib/guards.ts';
import { PACKAGE_ROOT, PACKAGE_VERSION } from './lib/package.ts';
import type { ChildMessage } from './supervisor.ts';

/** Secrets are only read from stdin, never argv. */
export type Command = (args: string[]) => Promise<number | undefined>;
/** Refuses anything but a port number here, before a daemon half-starts on it. */
function portFlag(args: string[]): number | undefined {
  const at = args.indexOf('--port');
  if (at < 0) return undefined;
  const value = args[at + 1];
  const port = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!(port >= 1 && port <= 65535))
    throw new Error(`--port needs a port number from 1 to 65535, got ${value === undefined ? 'nothing' : `"${value}"`}`);
  return port;
}

/** How long a stop gets before the process exits anyway: less than the supervisor's own patience (10 s, then SIGKILL). */
const STOP_DEADLINE_MS = 9000;

/** The supervisor (or launchd) waits for this exit before it starts the next daemon, so a stop that throws or hangs must not keep the process alive. */
export async function stopThenExit(
  stop: () => Promise<void>,
  opts: { exit?: (code: number) => void; deadlineMs?: number; log?: (line: string) => void } = {},
): Promise<void> {
  const { exit = (code) => process.exit(code), deadlineMs = STOP_DEADLINE_MS, log = (line) => console.error(line) } = opts;
  const giveUp = setTimeout(() => {
    log(`stopping took longer than ${deadlineMs} ms, exiting anyway`);
    exit(1);
  }, deadlineMs);
  let code = 0;
  try {
    await stop();
  } catch (e) {
    log(`stopping failed: ${errText(e)}`);
    code = 1;
  }
  clearTimeout(giveUp);
  exit(code);
}

/** A daemon reads the token file at every sign-in, so signing in once after a rotation makes it close the connections on the old token at once (it also watches the file). */
function signIn(config: Config, token: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${localUrl(config, 'ws')}/ws`);
    const done = (ok: boolean) => {
      clearTimeout(giveUp);
      ws.close();
      resolve(ok);
    };
    const giveUp = setTimeout(() => done(false), 3000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ op: 'auth', token })));
    // the only frame a daemon sends before a request is auth.ok
    ws.addEventListener('message', () => done(true));
    ws.addEventListener('close', () => done(false));
    ws.addEventListener('error', () => done(false));
  });
}

async function runDaemon(args: string[]): Promise<undefined> {
  const port = portFlag(args);
  const { installCrashPolicy, startDaemon } = await import('./daemon.ts');
  // with an IPC channel the parent is the supervisor of `ezai start`, which can start this daemon again
  const toSupervisor = process.send ? (m: ChildMessage) => process.send?.(m) : null;
  let stopping = false;
  let stopDaemon: (mode: StopMode) => Promise<void> = async () => {};
  const end = async (mode: StopMode) => {
    // a second signal while stopping must not close everything twice
    if (stopping) return;
    stopping = true;
    await stopThenExit(() => stopDaemon(mode));
  };
  const d = await startDaemon({
    port,
    allowNonLoopback: args.includes('--i-know'),
    sessionHosts: {},
    ...(toSupervisor ? { supervisor: process.ppid } : {}),
    update: {
      autoCheck: true,
      ...(toSupervisor
        ? {
            restart: ({ supervisor }) => {
              toSupervisor({ t: 'restart', supervisor });
              void end('detach');
            },
          }
        : {}),
    },
  });
  stopDaemon = d.stop;
  // a crash is followed by a new start (supervisor or launchd), so what can outlive this process is left running
  installCrashPolicy({ log: d.app.log, stop: () => d.stop('detach') });
  if (!['127.0.0.1', '::1', 'localhost'].includes(d.app.config.bind))
    console.warn(`WARNING: ezAI listens on ${d.app.config.bind}: anyone on that network who has the token has shell access.`);
  console.log(`ezAI is running on ${d.url}`);
  // the token link only goes to an interactive terminal, not into launchd log files
  if (process.stdout.isTTY) console.log(`Open: ${d.url}/#token=${d.token}`);
  else console.log('Token: run `ezai token`');
  // Ctrl-C stops for good; SIGTERM comes from launchd or systemd, also when they restart the service, so running sessions are left for the next daemon
  process.on('SIGINT', () => void end('stop'));
  process.on('SIGTERM', () => void end('detach'));
  // the supervisor is gone without stopping us: free the port for whoever starts next
  process.on('disconnect', () => void end('detach'));
  toSupervisor?.({ t: 'ready', rev: d.app.rev, healthUrl: `${d.url}/healthz` });
  // an update changes node_modules under this process, so what is otherwise imported on first use is loaded before one can run
  void import('./lib/updater.ts')
    .then((m) => m.preloadLazyPackages())
    .catch((e) => d.app.log.warn('could not preload the lazily imported packages', { error: errText(e) }));
  await new Promise(() => {});
  return undefined;
}

/** `ezai start` with its supervisor, in a process of its own that outlives this terminal; returns once the daemon answers. */
async function startInBackground(args: string[]): Promise<number> {
  const port = portFlag(args);
  const home = ezaiHome();
  const { AlreadyRunningError, instanceLockHolder } = await import('./lib/instance-lock.ts');
  const holder = instanceLockHolder(home);
  if (holder) throw new AlreadyRunningError(home, holder.pid);
  const { closeSync, mkdirSync, openSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const logs = join(home, 'logs');
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const out = openSync(join(logs, 'daemon.log'), 'a', 0o600);
  const err = openSync(join(logs, 'daemon.err.log'), 'a', 0o600);
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), 'start', ...args], {
    detached: true,
    stdio: ['ignore', out, err],
  });
  closeSync(out);
  closeSync(err);
  let exited = false;
  child.on('exit', () => {
    exited = true;
  });
  child.unref();
  const url = localUrl({ ...loadConfig(), ...(port ? { port } : {}) });
  for (let i = 0; i < 600 && !exited; i++) {
    const ok = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(1000) })
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) {
      console.log(`ezAI is running in the background on ${url}`);
      if (process.stdout.isTTY) console.log(`Open: ${url}/#token=${mainToken()}`);
      console.log('Stop it with `ezai stop`.');
      return 0;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  console.error(`ezAI did not start: see ${join(logs, 'daemon.err.log')}`);
  return 1;
}

export const COMMANDS: Record<string, Command> = {
  /** `--foreground` runs the daemon in this process, without the supervisor that restarts it; `--background` starts it detached. */
  async start(args) {
    if (args.includes('--foreground')) return runDaemon(args);
    if (args.includes('--background')) return startInBackground(args.filter((a) => a !== '--background'));
    portFlag(args); // refuse a bad --port here, not once per restart
    // checked here as well as in the daemon: a supervisor next to a live daemon would settle an update that is not its own
    const { AlreadyRunningError, instanceLockHolder } = await import('./lib/instance-lock.ts');
    const holder = instanceLockHolder(ezaiHome());
    if (holder) throw new AlreadyRunningError(ezaiHome(), holder.pid);
    const { supervise } = await import('./supervisor.ts');
    const { execRun } = await import('./lib/run.ts');
    const { refreshPlist, runningAs } = await import('./lib/startup.ts');
    const desktop = await import('./lib/desktop.ts');
    const home = ezaiHome();
    // launchd (our own service) and a systemd unit that says so both start ezAI at login, and a new supervisor after this one exits
    const atLogin = runningAs() !== null;
    try {
      if (runningAs() === 'launchd' && refreshPlist())
        console.log(
          '[ezai] updated the login item: ezAI gets the priority of an app from the next login, or now with `ezai service install`',
        );
    } catch (e) {
      console.error(`[ezai] could not update the login item: ${errText(e)}`);
    }
    const sup = supervise({
      home,
      root: PACKAGE_ROOT,
      child: { cmd: process.execPath, args: [...process.execArgv, fileURLToPath(import.meta.url), 'daemon', ...args] },
      run: execRun,
      log: (line) => console.log(`[ezai] supervisor: ${line}`),
      relaunchable: atLogin,
      onReady: () => {
        try {
          desktop.openDesktopAtLogin({
            home,
            atLogin,
            openDesktop: loadConfig().openDesktop === true,
            launch: () => {
              const r = desktop.launchDesktop();
              console.log(`[ezai] ${r.ok ? 'opened the desktop app' : r.error}`);
            },
          });
        } catch (e) {
          console.error(`[ezai] could not open the desktop app: ${errText(e)}`);
        }
      },
    });
    // passed on as they came: SIGINT (Ctrl-C, `ezai service uninstall`) stops the daemon for good, SIGTERM leaves its sessions for the next start
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.on(signal, () => {
        desktop.forgetDesktopOpened(home);
        sup.stop(signal);
      });
    return sup.done;
  },
  /** Internal: the daemon as the supervisor of `start` runs it. */
  daemon: runDaemon,
  /** Internal: a trial start on an empty temporary home, which an update runs before it restarts the real daemon. */
  async preflight() {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = mkdtempSync(join(tmpdir(), 'ezai-preflight-'));
    process.env.EZAI_HOME = home;
    // a start that hangs is a failed one
    setTimeout(() => {
      console.error('preflight: no result within 60 s');
      process.exit(1);
    }, 60_000).unref();
    try {
      const { startDaemon } = await import('./daemon.ts');
      const { defaultConfig } = await import('./core/config.ts');
      const { silentLogger } = await import('./core/app.ts');
      const d = await startDaemon({ config: defaultConfig(0), port: 0, logger: silentLogger });
      try {
        const health: unknown = await fetch(`${d.url}/healthz`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json());
        if (typeof health !== 'object' || health === null || !('ok' in health) || health.ok !== true)
          throw new Error('/healthz did not answer ok');
      } finally {
        await d.stop();
      }
    } catch (e) {
      console.error(`preflight: ${errText(e)}`);
      return 1;
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    console.log('preflight ok');
    return 0;
  },
  /** The token goes in the URL fragment, which is never sent to the server, and never on a command line, which other users can read. */
  async open() {
    const url = localUrl(loadConfig());
    const refusal = await (await import('./lib/listener.ts')).tokenRefusal(url);
    if (refusal) {
      console.error(refusal);
      return 1;
    }
    const { openPage } = await import('./lib/open-page.ts');
    const page = openPage(ezaiHome(), `${url}/#token=${encodeURIComponent(mainToken())}`);
    const { spawn } = await import('node:child_process');
    const opener = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [page.path], { stdio: 'ignore', detached: true });
    opener.on('error', () => console.error(`could not open a browser; open ${url}/#token=… yourself (ezai token prints the token)`));
    opener.on('spawn', () => console.log(`opened ${url}`));
    opener.unref();
    await page.removed;
    return 0;
  },
  async desktop() {
    const { launchDesktop } = await import('./lib/desktop.ts');
    const r = launchDesktop();
    if (!r.ok) {
      console.error(r.error);
      return 1;
    }
    console.log('ezAI desktop started');
    return 0;
  },
  async token(args) {
    if (!args.includes('--rotate')) {
      console.log(mainToken());
      return;
    }
    const token = rotateMainToken();
    console.log(token);
    const config = loadConfig();
    const refusal = await (await import('./lib/listener.ts')).tokenRefusal(localUrl(config));
    // stderr, so stdout stays the token alone
    console.error(
      !refusal && (await signIn(config, token))
        ? 'The running daemon closed every connection made with the old token.'
        : `${refusal ?? 'No daemon answered on the configured port.'} A running daemon refuses the old token from now on, and closes its open connections within seconds.`,
    );
  },
  async status() {
    const c = loadConfig();
    try {
      const health: unknown = await fetch(`${localUrl(c)}/healthz`, { signal: AbortSignal.timeout(5000) }).then((x) => x.json());
      // whatever answers on the port: only a daemon says which version it is
      const version = isRecord(health) && typeof health.version === 'string' ? health.version : 'unknown';
      console.log(`running (v${version}) on ${c.port}`);
      return 0;
    } catch {
      console.log('not running');
      return 1;
    }
  },
};

const USAGE = `usage: ezai [command]

  start [--port N] [--foreground | --background]
                                         run the daemon (the default); --background returns once it runs
  stop                                   stop the daemon and end its sessions
  status                                 say whether the daemon runs
  open                                   open the app in the default browser
  desktop                                start the desktop app
  token [--rotate]                       print the access token, or replace it
  profile list | add | test | remove     manage accounts
  service install | uninstall | status   start at login (launchd)
  doctor                                 check what ezAI needs on this computer
  help | --version                       this text, or the version`;

async function main() {
  const [cmd = 'start', ...rest] = process.argv.slice(2);
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(USAGE);
    return;
  }
  if (cmd === '--version') {
    console.log(PACKAGE_VERSION);
    return;
  }
  await (await import('./commands.ts')).registerCommands(COMMANDS);
  const fn = COMMANDS[cmd];
  if (!fn) {
    console.error(`unknown command: ${cmd}\navailable: ${Object.keys(COMMANDS).join(', ')}`);
    process.exit(2);
  }
  const code = await fn(rest);
  if (typeof code === 'number') process.exit(code);
}

/** True when Node was started with this file (also through the `ezai` link npm makes), not when it is imported. */
function isMain(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  });
}
