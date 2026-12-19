// Phone access: the Tailscale CLI's commands and answers, and the ops on the stand-in CLI (never this machine's Tailscale).
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { TailscaleError } from '../../protocol/index.ts';
import { authAddress } from '../src/core/server.ts';
import {
  failureReason,
  findTailscale,
  findUrl,
  isOurTarget,
  offArgs,
  onArgs,
  parseServeConfig,
  parseStatus,
  serveStatusArgs,
  statusArgs,
  tailscaleRun,
} from '../src/lib/tailscale.ts';
import { FAKE_FUNNEL_URL, FAKE_LOGIN_URL, FAKE_SERVE_URL, fakeTailscale } from './fakes/fake-tailscale.ts';
import { closeCodeOf, connect, startTestDaemon, type TestClient, type TestDaemon, tempDir, within } from './helpers.ts';

const DNS = 'ezai-mac.tail1234.ts.net';
const URL_ = `https://${DNS}`;
const fake = fakeTailscale(tempDir('tailscale'));
process.env.EZAI_TAILSCALE = fake.bin;

test('findTailscale: the override, then the PATH and install folders, then the macOS app', () => {
  const dir = tempDir('ts-path');
  const onPath = join(dir, 'bin');
  mkdirSync(onPath);
  writeFileSync(join(onPath, 'tailscale'), '#!/bin/sh\n');
  chmodSync(join(onPath, 'tailscale'), 0o755);
  const app = join(dir, 'Tailscale');
  writeFileSync(app, '#!/bin/sh\n');
  chmodSync(app, 0o755);
  assert.equal(findTailscale({ EZAI_TAILSCALE: '/x/ts', PATH: onPath }, app), '/x/ts');
  assert.equal(findTailscale({ PATH: onPath }, app), join(onPath, 'tailscale'));
  const empty = join(dir, 'empty');
  mkdirSync(empty);
  // the install folders are searched too, so only a machine without any Tailscale there gets the app path
  const found = findTailscale({ PATH: empty }, app);
  assert.ok(found === app || found?.endsWith('/tailscale'), String(found));
  if (found === app) assert.equal(findTailscale({ PATH: empty }, join(dir, 'missing')), null);
});

test('commands: background serve and funnel on https 443, and off for only that handler', () => {
  assert.deepEqual(statusArgs(), ['status', '--json']);
  assert.deepEqual(serveStatusArgs(), ['serve', 'status', '--json']);
  assert.deepEqual(onArgs('serve', 'http://127.0.0.1:7777'), ['serve', '--bg', '--yes', '--https=443', 'http://127.0.0.1:7777']);
  assert.deepEqual(onArgs('funnel', 'http://127.0.0.1:7777'), ['funnel', '--bg', '--yes', '--https=443', 'http://127.0.0.1:7777']);
  assert.deepEqual(offArgs(), ['serve', '--https=443', 'off']);
  assert.deepEqual(offArgs('funnel'), ['funnel', '--https=443', 'off']);
});

test('parseStatus: state, name without the dot, online and the sign-in link', () => {
  assert.deepEqual(
    parseStatus(JSON.stringify({ Version: '1.90.1', BackendState: 'Running', AuthURL: '', Self: { DNSName: `${DNS}.`, Online: true } })),
    { version: '1.90.1', state: 'Running', dnsName: DNS, online: true, authUrl: null },
  );
  assert.deepEqual(parseStatus(JSON.stringify({ BackendState: 'NeedsLogin', AuthURL: FAKE_LOGIN_URL, Self: { DNSName: '' } })), {
    version: null,
    state: 'NeedsLogin',
    dnsName: null,
    online: false,
    authUrl: FAKE_LOGIN_URL,
  });
  assert.equal(parseStatus('failed to connect to local tailscaled'), null);
  assert.equal(parseStatus('[]'), null);
});

test('parseServeConfig: ours at /, with or without Funnel, and what else holds the port', () => {
  const host = `${DNS}:443`;
  const web = (handlers: object, funnel = false) =>
    JSON.stringify({
      TCP: { '443': { HTTPS: true } },
      Web: { [host]: { Handlers: handlers } },
      AllowFunnel: funnel ? { [host]: true } : {},
    });
  assert.deepEqual(parseServeConfig('{}', DNS, 7777), { served: false, funneled: false, others: [] });
  assert.deepEqual(parseServeConfig('', DNS, 7777), { served: false, funneled: false, others: [] });
  assert.deepEqual(parseServeConfig(web({ '/': { Proxy: 'http://127.0.0.1:7777' } }), DNS, 7777), {
    served: true,
    funneled: false,
    others: [],
  });
  assert.deepEqual(parseServeConfig(web({ '/': { Proxy: 'http://127.0.0.1:7777' } }, true), DNS, 7777), {
    served: true,
    funneled: true,
    others: [],
  });
  // another port of this machine is not ezAI
  assert.deepEqual(parseServeConfig(web({ '/': { Proxy: 'http://127.0.0.1:3000' } }, true), DNS, 7777), {
    served: false,
    funneled: false,
    others: ['/ http://127.0.0.1:3000'],
  });
  assert.deepEqual(
    parseServeConfig(web({ '/': { Proxy: 'http://localhost:7777' }, '/grafana': { Proxy: 'http://127.0.0.1:3000' } }), DNS, 7777),
    {
      served: true,
      funneled: false,
      others: ['/grafana http://127.0.0.1:3000'],
    },
  );
  assert.deepEqual(parseServeConfig(JSON.stringify({ TCP: { '443': { TCPForward: '127.0.0.1:22' } } }), DNS, 7777)?.others, [
    'tcp 127.0.0.1:22',
  ]);
  // another name of a service on the tailnet is not this machine's https port
  assert.equal(parseServeConfig(web({ '/': { Proxy: 'http://127.0.0.1:7777' } }), 'other.tail1234.ts.net', 7777)?.served, false);
  assert.equal(parseServeConfig('not json', DNS, 7777), null);
});

test('isOurTarget: http on a loopback name with this port only', () => {
  assert.ok(isOurTarget('http://127.0.0.1:7777', 7777));
  assert.ok(isOurTarget('http://localhost:7777/', 7777));
  assert.ok(isOurTarget('http://[::1]:7777', 7777));
  assert.ok(isOurTarget('127.0.0.1:7777', 7777));
  assert.ok(!isOurTarget('https+insecure://127.0.0.1:7777', 7777));
  assert.ok(!isOurTarget('http://192.168.1.2:7777', 7777));
  assert.ok(!isOurTarget('http://127.0.0.1:7778', 7777));
  assert.ok(!isOurTarget(undefined, 7777));
});

test('findUrl and failureReason read what the CLI printed', () => {
  const funnel = `Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         ${FAKE_FUNNEL_URL}\n`;
  assert.equal(findUrl(funnel), FAKE_FUNNEL_URL);
  assert.equal(failureReason(funnel), 'funnel_disabled');
  assert.equal(
    failureReason('Funnel not available; "funnel" node attribute not set. See https://tailscale.com/s/no-funnel.'),
    'funnel_disabled',
  );
  assert.equal(findUrl('See https://tailscale.com/s/no-funnel.'), 'https://tailscale.com/s/no-funnel');
  assert.equal(failureReason(`Serve is not enabled on your tailnet.\nTo enable, visit:\n\n ${FAKE_SERVE_URL}\n`), 'serve_disabled');
  assert.equal(failureReason('Logged out.'), 'logged_out');
  assert.equal(failureReason('something else broke'), 'failed');
  // a success message names the machine's own address: that is no link to follow
  assert.equal(findUrl(`Available on the internet:\n\n${URL_}/\n`, [URL_]), null);
});

test('tailscaleRun ends a command that waits for the tailnet admin once the link is out, and one that hangs at its time limit', async () => {
  fake.set({ funnelAllowed: false, config: {} });
  const started = Date.now();
  const r = await within(tailscaleRun()(fake.bin, onArgs('funnel', 'http://127.0.0.1:1')), 10_000, 'funnel without permission');
  assert.equal(r.code, 1);
  assert.ok(r.stdout.includes(FAKE_FUNNEL_URL));
  assert.ok(Date.now() - started < 10_000);
  const hang = join(tempDir('ts-hang'), 'tailscale');
  writeFileSync(hang, '#!/bin/sh\nexec sleep 30\n');
  chmodSync(hang, 0o755);
  assert.equal((await tailscaleRun(300)(hang, statusArgs())).code, 124);
  assert.equal((await tailscaleRun()(join(tempDir('ts-none'), 'tailscale'), statusArgs())).code, 127);
  fake.set({ funnelAllowed: true });
});

test('authAddress: a client behind Tailscale counts as its own address, a direct one as the socket', () => {
  const req = (remoteAddress: string, xff?: string | string[]) =>
    ({ socket: { remoteAddress }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } }) as unknown as Parameters<
      typeof authAddress
    >[0];
  assert.equal(authAddress(req('127.0.0.1')), '127.0.0.1');
  assert.equal(authAddress(req('127.0.0.1', '100.64.0.7')), 'fwd:100.64.0.7');
  // the last entry is the one the proxy saw; what a client sent comes before it
  assert.equal(authAddress(req('::1', '6.6.6.6, 203.0.113.9')), 'fwd:203.0.113.9');
  // only a proxy on this machine is believed
  assert.equal(authAddress(req('192.168.1.5', '100.64.0.7')), '192.168.1.5');
});

let td: TestDaemon;
let c: TestClient;
const config = () => JSON.parse(readFileSync(join(td.home, 'config.json'), 'utf8'));
/** Only the commands that change something. */
const changes = () => fake.calls().filter((l) => !l.endsWith('--json'));
const target = () => `http://127.0.0.1:${td.port}`;
const errorOf = async (params: object): Promise<{ code: string; details: TailscaleError }> => {
  const r = await c.raw('tailscale.set', params);
  assert.equal(r.ok, false, JSON.stringify(r));
  return { code: String(r.error?.code), details: r.error?.details as TailscaleError };
};
/** The status of a GET that names the server as `host`. */
const statusFor = (host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: td.port, path: '/healthz', headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });

before(async () => {
  td = await startTestDaemon();
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});
beforeEach(async () => {
  process.env.EZAI_TAILSCALE = fake.bin;
  fake.set({ state: 'Running', dnsName: DNS, serveAllowed: true, funnelAllowed: true, config: {} });
  await c.request('tailscale.set', { serve: false, funnel: false });
  fake.clearCalls();
});

test('not installed: the status says so, and turning it on fails without saving', async () => {
  process.env.EZAI_TAILSCALE = join(td.home, 'nowhere', 'tailscale');
  const st = await c.request('tailscale.status');
  assert.equal(st.installed, false);
  assert.equal(st.url, null);
  const { code, details } = await errorOf({ serve: true, funnel: false });
  assert.equal(code, 'unavailable');
  assert.equal(details.reason, 'not_installed');
  assert.deepEqual((await c.request('tailscale.status')).settings, { serve: false, funnel: false });
  assert.equal((await c.request('tailscale.status')).error?.reason, 'not_installed');
  // off needs nothing of Tailscale
  assert.equal((await c.request('tailscale.set', { serve: false, funnel: false })).error, null);
});

test('signed out: the sign-in link comes with the status and with the error', async () => {
  fake.set({ state: 'NeedsLogin', authUrl: FAKE_LOGIN_URL });
  const st = await c.request('tailscale.status');
  assert.deepEqual([st.installed, st.loggedIn, st.state, st.loginUrl, st.url], [true, false, 'NeedsLogin', FAKE_LOGIN_URL, null]);
  assert.equal(st.version, '1.90.0-fake');
  const { details } = await errorOf({ serve: true, funnel: false });
  assert.deepEqual(details, { reason: 'logged_out', message: 'Tailscale is not signed in', url: FAKE_LOGIN_URL });
  assert.deepEqual(changes(), []);
});

test('serve on: one background command to this daemon, the origin allowed at once, saved; off removes both', async () => {
  const before = await c.request('tailscale.status');
  assert.deepEqual([before.loggedIn, before.online, before.url, before.served], [true, true, URL_, false]);
  assert.equal(await statusFor(DNS), 403);

  const st = await c.request('tailscale.set', { serve: true, funnel: false });
  assert.deepEqual(changes(), [`serve --bg --yes --https=443 ${target()}`]);
  assert.deepEqual([st.served, st.funneled, st.settings, st.error], [true, false, { serve: true, funnel: false }, null]);
  assert.equal((await c.waitEvent('tailscale.updated', (e) => e.status.served)).status.url, URL_);
  // the Host check and the WebSocket origin follow without a restart
  assert.equal(await statusFor(DNS), 200);
  assert.equal(await closeCodeOf(td.wsUrl, { origin: URL_, headers: { host: DNS }, send: { op: 'auth', token: 'nope' } }), 4001);
  assert.ok(config().allowedOrigins.includes(URL_));
  assert.deepEqual(config().tailscale, { serve: true, funnel: false, origin: URL_ });
  const audit = await c.request('audit.list', { limit: 5 });
  assert.ok(audit.some((a) => a.op === 'tailscale.set' && a.summary === 'tailscale serve on, funnel off'));

  // the same again changes nothing
  await c.request('tailscale.set', { serve: true, funnel: false });
  assert.equal(changes().length, 1);

  const off = await c.request('tailscale.set', { serve: false, funnel: false });
  assert.deepEqual(changes().slice(1), ['serve --https=443 off']);
  assert.deepEqual([off.served, off.settings], [false, { serve: false, funnel: false }]);
  assert.equal(await statusFor(DNS), 403);
  assert.ok(!config().allowedOrigins.includes(URL_));
  assert.equal(config().tailscale.origin, undefined);
});

test('funnel implies serve; funnel off keeps serving on the tailnet', async () => {
  const st = await c.request('tailscale.set', { serve: false, funnel: true });
  assert.deepEqual(changes(), [`funnel --bg --yes --https=443 ${target()}`]);
  assert.deepEqual([st.served, st.funneled, st.settings], [true, true, { serve: true, funnel: true }]);
  assert.equal(fake.state().config.AllowFunnel?.[`${DNS}:443`], true);

  const tailnet = await c.request('tailscale.set', { serve: true, funnel: false });
  assert.deepEqual(changes().slice(1), ['funnel --https=443 off', `serve --bg --yes --https=443 ${target()}`]);
  assert.deepEqual([tailnet.served, tailnet.funneled], [true, false]);
  assert.equal(await statusFor(DNS), 200);
});

test('a tailnet that does not allow Funnel: the link to allow it, quickly, and nothing saved', async () => {
  fake.set({ funnelAllowed: false });
  const started = Date.now();
  const { code, details } = await within(errorOf({ serve: true, funnel: true }), 15_000, 'funnel refused');
  assert.ok(Date.now() - started < 15_000);
  assert.equal(code, 'unavailable');
  assert.equal(details.reason, 'funnel_disabled');
  assert.equal(details.url, FAKE_FUNNEL_URL);
  const st = await c.request('tailscale.status');
  assert.deepEqual([st.funneled, st.settings, st.error?.url], [false, { serve: false, funnel: false }, FAKE_FUNNEL_URL]);
  assert.ok(!config().allowedOrigins.includes(URL_));

  fake.set({ serveAllowed: false });
  const serve = await errorOf({ serve: true, funnel: false });
  assert.deepEqual([serve.details.reason, serve.details.url], ['serve_disabled', FAKE_SERVE_URL]);
});

test('what the user serves on the port is never replaced, opened to the internet or removed', async () => {
  const host = `${DNS}:443`;
  fake.set({ config: { TCP: { '443': { HTTPS: true } }, Web: { [host]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } } });
  const taken = await errorOf({ serve: true, funnel: false });
  assert.equal(taken.code, 'conflict');
  assert.equal(taken.details.reason, 'taken');
  await c.request('tailscale.set', { serve: false, funnel: false });
  assert.deepEqual(changes(), []);
  assert.equal(fake.state().config.Web?.[host]?.Handlers['/']?.Proxy, 'http://127.0.0.1:3000');

  // another path next to ezAI's: serving is fine, Funnel would publish that path as well
  fake.set({
    config: { TCP: { '443': { HTTPS: true } }, Web: { [host]: { Handlers: { '/grafana': { Proxy: 'http://127.0.0.1:3000' } } } } },
  });
  await c.request('tailscale.set', { serve: true, funnel: false });
  const funnel = await errorOf({ serve: true, funnel: true });
  assert.deepEqual([funnel.code, funnel.details.reason], ['conflict', 'taken']);
  assert.match(funnel.details.message, /\/grafana/);
  await c.request('tailscale.set', { serve: false, funnel: false });
  assert.equal(fake.state().config.Web?.[host]?.Handlers['/grafana']?.Proxy, 'http://127.0.0.1:3000');
  assert.equal(fake.state().config.Web?.[host]?.Handlers['/'], undefined);
});

test('an origin the user listed is not removed; a renamed machine moves the one ezAI added', async () => {
  await c.request('tailscale.set', { serve: true, funnel: false });
  const renamed = 'ezai-mac-1.tail1234.ts.net';
  const cfg = fake.state().config;
  fake.set({ dnsName: renamed, config: { ...cfg, Web: { [`${renamed}:443`]: cfg.Web?.[`${DNS}:443`] ?? { Handlers: {} } } } });
  assert.equal((await c.request('tailscale.status')).url, `https://${renamed}`);
  assert.ok(config().allowedOrigins.includes(`https://${renamed}`));
  assert.ok(!config().allowedOrigins.includes(URL_));
  assert.equal(await statusFor(DNS), 403);
  assert.equal(await statusFor(renamed), 200);
  await c.request('tailscale.set', { serve: false, funnel: false });

  fake.set({ dnsName: DNS, config: {} });
  td.app.config.allowedOrigins.push(URL_);
  await c.request('tailscale.set', { serve: true, funnel: false });
  await c.request('tailscale.set', { serve: false, funnel: false });
  assert.ok(td.app.config.allowedOrigins.includes(URL_));
  td.app.config.allowedOrigins = td.app.config.allowedOrigins.filter((o) => o !== URL_);
});

test('at start a saved choice is applied again in the background, on the port the daemon listens on', async () => {
  fake.set({ config: {} });
  const d = await startTestDaemon((cfg) => {
    cfg.tailscale = { serve: true, funnel: true };
  });
  try {
    const dc = await connect(d);
    const done = await dc.waitEvent('tailscale.updated');
    assert.deepEqual([done.status.served, done.status.funneled, done.status.error], [true, true, null]);
    assert.ok(fake.calls().includes(`funnel --bg --yes --https=443 http://127.0.0.1:${d.port}`));
    assert.ok(d.app.config.allowedOrigins.includes(URL_));
    dc.close();
  } finally {
    await d.stop();
  }
});

test('a re-apply at start that fails leaves the daemon running and the reason in the status', async () => {
  fake.set({ state: 'NeedsLogin', authUrl: FAKE_LOGIN_URL });
  const d = await startTestDaemon((cfg) => {
    cfg.tailscale = { serve: true, funnel: false };
  });
  try {
    const dc = await connect(d);
    const done = await dc.waitEvent('tailscale.updated');
    assert.deepEqual(done.status.error, { reason: 'logged_out', message: 'Tailscale is not signed in', url: FAKE_LOGIN_URL });
    assert.deepEqual(done.status.settings, { serve: true, funnel: false });
    assert.equal((await dc.request('tailscale.status')).error?.reason, 'logged_out');
    dc.close();
  } finally {
    await d.stop();
  }
});
