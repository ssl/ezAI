// The Tailscale CLI as Settings › Phone access uses it: find it, build its commands, read its JSON and its errors.
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { findOnPath, searchPath } from './bin-path.ts';
import { isRecord } from './guards.ts';
import type { RunResult } from './run.ts';

/** The CLI inside the macOS app (standalone and App Store), which is not on the PATH unless the user linked it. */
export const MAC_APP_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
/** One of the three ports Funnel allows, and the one a plain https:// address uses. */
export const HTTPS_PORT = 443;
const TIMEOUT_MS = 20_000;

/** EZAI_TAILSCALE first (tests, unusual installs), then the PATH with the usual install folders, then the macOS app; null when none is there. */
export function findTailscale(env: NodeJS.ProcessEnv = process.env, macApp = MAC_APP_CLI): string | null {
  if (env.EZAI_TAILSCALE) return env.EZAI_TAILSCALE;
  const onPath = findOnPath('tailscale', searchPath(env.PATH));
  if (onPath) return onPath;
  try {
    accessSync(macApp, constants.X_OK);
    return macApp;
  } catch {
    return null;
  }
}

export const statusArgs = (): string[] => ['status', '--json'];
export const serveStatusArgs = (): string[] => ['serve', 'status', '--json'];
/** In the background, so the handler stays after the CLI exits and across restarts of tailscaled; `--yes` so it never waits on a prompt. */
export const onArgs = (kind: 'serve' | 'funnel', target: string): string[] => [kind, '--bg', '--yes', `--https=${HTTPS_PORT}`, target];
/** Removes only the handler at / of the https port, with its Funnel; other ports, paths and services stay. */
export const offArgs = (kind: 'serve' | 'funnel' = 'serve'): string[] => [kind, `--https=${HTTPS_PORT}`, 'off'];

export interface TailscaleSelf {
  version: string | null;
  /** BackendState: Running, NeedsLogin, NeedsMachineAuth, Stopped, Starting, NoState. */
  state: string | null;
  /** Without the trailing dot. */
  dnsName: string | null;
  online: boolean;
  /** Where to sign in, while the state asks for it. */
  authUrl: string | null;
}

/** Reads `tailscale status --json`; null when it is not that JSON. */
export function parseStatus(text: string): TailscaleSelf | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || typeof raw.BackendState !== 'string') return null;
  const self = isRecord(raw.Self) ? raw.Self : {};
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const dns = str(self.DNSName)?.replace(/\.$/, '') ?? null;
  return {
    version: str(raw.Version),
    state: str(raw.BackendState),
    dnsName: dns,
    online: self.Online === true,
    authUrl: str(raw.AuthURL),
  };
}

export interface ServeState {
  /** The handler at / of the https port proxies to this daemon. */
  served: boolean;
  /** And Funnel is on for that port. */
  funneled: boolean;
  /** What else holds the https port: the target at / when it is not this daemon, or other paths and TCP forwarding. */
  others: string[];
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** Whether a proxy target of the serve config is this daemon: http on a loopback name with its port. */
export function isOurTarget(proxy: unknown, port: number): boolean {
  if (typeof proxy !== 'string') return false;
  const url = URL.parse(/^[a-z+]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`);
  return !!url && url.protocol === 'http:' && LOOPBACK.has(url.hostname) && Number(url.port || 80) === port;
}

/** Reads `tailscale serve status --json` (an ipn.ServeConfig, `{}` when nothing is served) for the https port of `dnsName`. */
export function parseServeConfig(text: string, dnsName: string, port: number): ServeState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim() || '{}');
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const hostPort = `${dnsName}:${HTTPS_PORT}`;
  const web = isRecord(raw.Web) ? raw.Web : {};
  const site = isRecord(web[hostPort]) ? web[hostPort] : {};
  const handlers = isRecord(site.Handlers) ? site.Handlers : {};
  const others: string[] = [];
  let served = false;
  for (const [path, h] of Object.entries(handlers)) {
    const proxy = isRecord(h) ? h.Proxy : undefined;
    if (path === '/' && isOurTarget(proxy, port)) served = true;
    else others.push(`${path} ${typeof proxy === 'string' ? proxy : isRecord(h) && typeof h.Path === 'string' ? h.Path : 'handler'}`);
  }
  const tcp = isRecord(raw.TCP) ? raw.TCP : {};
  const tcpPort = tcp[String(HTTPS_PORT)];
  if (isRecord(tcpPort) && typeof tcpPort.TCPForward === 'string') others.push(`tcp ${tcpPort.TCPForward}`);
  const funnel = isRecord(raw.AllowFunnel) ? raw.AllowFunnel : {};
  return { served, funneled: served && funnel[hostPort] === true, others };
}

/** The first https URL in the CLI's output that is not one of `skip` (its own address in a success message). */
export function findUrl(text: string, skip: string[] = []): string | null {
  for (const [url] of text.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    const clean = url.replace(/[.,;:)]+$/, '');
    if (!skip.some((s) => clean.startsWith(s))) return clean;
  }
  return null;
}

/** Why a serve or funnel command failed, from what it printed. */
export function failureReason(text: string): 'funnel_disabled' | 'serve_disabled' | 'logged_out' | 'failed' {
  if (/logged out|needs ?login|not logged in|log in/i.test(text)) return 'logged_out';
  if (/funnel/i.test(text) && /(not (enabled|available|allowed|permitted)|node attribute|to enable)/i.test(text)) return 'funnel_disabled';
  if (/(serve|https)[^\n]*not (enabled|available)|to enable/i.test(text)) return 'serve_disabled';
  return 'failed';
}

/** Runs the CLI with `args`. Never rejects. */
export type TailscaleRun = (bin: string, args: string[]) => Promise<RunResult>;

/**
 * Without a terminal and with stdin closed, so the CLI cannot wait for an answer. When the tailnet has to allow Serve or
 * Funnel first, the CLI prints a login.tailscale.com link and waits for that: the process is ended once the link is out.
 */
export function tailscaleRun(timeoutMs = TIMEOUT_MS): TailscaleRun {
  return (bin, args) =>
    new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (r: RunResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r);
      };
      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ code: 124, stdout, stderr: `${stderr}\ntimed out after ${Math.round(timeoutMs / 1000)} s` });
      }, timeoutMs);
      // only a command that changes something waits for a link; the JSON of a status holds the sign-in link as data
      const watch = !args.includes('--json');
      const waitsForLink = () => {
        if (!watch || !/https:\/\/login\.tailscale\.com\/\S+\s/.test(stdout + stderr)) return;
        child.kill('SIGKILL');
        finish({ code: 1, stdout, stderr });
      };
      child.stdout.on('data', (d) => {
        stdout += d;
        waitsForLink();
      });
      child.stderr.on('data', (d) => {
        stderr += d;
        waitsForLink();
      });
      child.on('error', (e) => finish({ code: 127, stdout, stderr: e.message }));
      child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }));
    });
}
