// Stand-in for the `tailscale` CLI (EZAI_TAILSCALE): `status --json`, `serve status --json`, and Serve and Funnel on the https
// port, on and off. Its state lives in the JSON file EZAI_FAKE_TAILSCALE_STATE and every call is appended to
// EZAI_FAKE_TAILSCALE_LOG. A Funnel the tailnet does not allow prints the link to allow it and then waits, as the real one does.
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FakeTailscaleState {
  /** BackendState; 'down' answers as when tailscaled does not run. */
  state: 'Running' | 'NeedsLogin' | 'down';
  dnsName: string;
  authUrl?: string;
  serveAllowed: boolean;
  funnelAllowed: boolean;
  /** An ipn.ServeConfig. */
  config: {
    TCP?: Record<string, unknown>;
    Web?: Record<string, { Handlers: Record<string, { Proxy?: string }> }>;
    AllowFunnel?: Record<string, boolean>;
  };
}

export const FAKE_LOGIN_URL = 'https://login.tailscale.com/a/fake0login';
export const FAKE_FUNNEL_URL = 'https://login.tailscale.com/f/funnel?node=nFAKE';
export const FAKE_SERVE_URL = 'https://login.tailscale.com/f/serve?node=nFAKE';

export interface FakeTailscale {
  bin: string;
  /** Every call, its arguments joined by spaces. */
  calls(): string[];
  clearCalls(): void;
  state(): FakeTailscaleState;
  set(patch: Partial<FakeTailscaleState>): void;
}

/** Writes the executable into `dir` and its starting state; `EZAI_TAILSCALE=bin` makes the daemon use it. */
export function fakeTailscale(dir: string, start: Partial<FakeTailscaleState> = {}): FakeTailscale {
  const bin = join(dir, 'tailscale');
  const script = import.meta.filename;
  const stateFile = join(dir, 'tailscale-state.json');
  const log = join(dir, 'tailscale-calls');
  writeFileSync(
    bin,
    `#!/bin/sh\nEZAI_FAKE_TAILSCALE_STATE="${stateFile}" EZAI_FAKE_TAILSCALE_LOG="${log}" exec "${process.execPath}" "${script}" "$@"\n`,
  );
  chmodSync(bin, 0o755);
  const initial: FakeTailscaleState = {
    state: 'Running',
    dnsName: 'ezai-mac.tail1234.ts.net',
    serveAllowed: true,
    funnelAllowed: true,
    config: {},
    ...start,
  };
  writeFileSync(stateFile, JSON.stringify(initial));
  writeFileSync(log, '');
  return fakeTailscaleIn(dir);
}

/** The stand-in `fakeTailscale` made in `dir`, from another process (the e2e specs). */
export function fakeTailscaleIn(dir: string): FakeTailscale {
  const stateFile = join(dir, 'tailscale-state.json');
  const log = join(dir, 'tailscale-calls');
  const bin = join(dir, 'tailscale');
  const state = (): FakeTailscaleState => JSON.parse(readFileSync(stateFile, 'utf8'));
  return {
    bin,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    clearCalls: () => writeFileSync(log, ''),
    state,
    set: (patch) => writeFileSync(stateFile, JSON.stringify({ ...state(), ...patch })),
  };
}

function main(args: string[]): number | 'wait' {
  const stateFile = String(process.env.EZAI_FAKE_TAILSCALE_STATE);
  appendFileSync(String(process.env.EZAI_FAKE_TAILSCALE_LOG), `${args.join(' ')}\n`);
  const s: FakeTailscaleState = JSON.parse(readFileSync(stateFile, 'utf8'));
  const save = () => writeFileSync(stateFile, JSON.stringify(s));
  const out = (text: string) => process.stdout.write(`${text}\n`);
  const err = (text: string) => process.stderr.write(`${text}\n`);
  const line = args.join(' ');
  if (s.state === 'down') {
    err(
      'failed to connect to local Tailscale daemon for /localapi/v0/status; not running? Error: dial unix /var/run/tailscaled.socket: connect: no such file or directory',
    );
    return 1;
  }
  if (line === 'version') {
    out('1.90.0-fake');
    return 0;
  }
  if (line === 'status --json') {
    out(
      JSON.stringify({
        Version: '1.90.0-fake',
        BackendState: s.state,
        AuthURL: s.state === 'NeedsLogin' ? (s.authUrl ?? '') : '',
        Self: { DNSName: s.state === 'Running' ? `${s.dnsName}.` : '', Online: s.state === 'Running' },
      }),
    );
    return 0;
  }
  if (line === 'serve status --json' || line === 'funnel status --json') {
    out(JSON.stringify(s.config, null, 2));
    return 0;
  }
  const [kind, ...rest] = args;
  if (kind !== 'serve' && kind !== 'funnel') {
    err(`unknown command ${line}`);
    return 1;
  }
  const hostPort = `${s.dnsName}:443`;
  if (rest.join(' ') === '--https=443 off') {
    const site = s.config.Web?.[hostPort];
    if (!site?.Handlers['/']) {
      err('error: failed to remove web serve: handler does not exist');
      return 1;
    }
    delete site.Handlers['/'];
    if (!Object.keys(site.Handlers).length) {
      delete s.config.Web?.[hostPort];
      delete s.config.TCP?.['443'];
      delete s.config.AllowFunnel?.[hostPort];
    }
    save();
    return 0;
  }
  const [bg, yes, https, target, ...extra] = rest;
  if (bg !== '--bg' || yes !== '--yes' || https !== '--https=443' || !target || extra.length) {
    err(`the stand-in only knows "${kind} --bg --yes --https=443 <target>" and "${kind} --https=443 off", got: ${line}`);
    return 2;
  }
  if (s.state !== 'Running') {
    err('Logged out.');
    return 1;
  }
  if (!s.serveAllowed) {
    out(`Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         ${FAKE_SERVE_URL}\n`);
    return 'wait';
  }
  if (kind === 'funnel' && !s.funnelAllowed) {
    out(`Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         ${FAKE_FUNNEL_URL}\n`);
    return 'wait';
  }
  s.config.TCP = { ...s.config.TCP, '443': { HTTPS: true } };
  const site = s.config.Web?.[hostPort] ?? { Handlers: {} };
  site.Handlers['/'] = { Proxy: target };
  s.config.Web = { ...s.config.Web, [hostPort]: site };
  s.config.AllowFunnel = { ...s.config.AllowFunnel };
  if (kind === 'funnel') s.config.AllowFunnel[hostPort] = true;
  else delete s.config.AllowFunnel[hostPort];
  save();
  out(
    `Available ${kind === 'funnel' ? 'on the internet' : 'within your tailnet'}:\n\nhttps://${s.dnsName}/\n|-- proxy ${target}\n\nServe started and running in the background.\nTo disable the proxy, run: tailscale ${kind} --https=443 off`,
  );
  return 0;
}

if (process.argv[1] === import.meta.filename && existsSync(String(process.env.EZAI_FAKE_TAILSCALE_STATE))) {
  const code = main(process.argv.slice(2));
  // waits for the tailnet's admin like the real CLI; the daemon has to end it
  if (code === 'wait') setInterval(() => {}, 60_000);
  else process.exitCode = code;
}
