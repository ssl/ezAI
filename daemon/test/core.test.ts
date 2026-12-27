import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, test } from 'node:test';
import { S, validate } from '../../protocol/schema.ts';
import { defaultConfig, ezaiHome, loadConfig, localUrl, parseConfig, saveConfig } from '../src/core/config.ts';
import { migrate, openDb, rows } from '../src/core/db.ts';
import { createSecrets } from '../src/core/secrets.ts';
import { AUTH_TIMEOUT_MS, startServer } from '../src/core/server.ts';
import { installCrashPolicy } from '../src/daemon.ts';
import { text } from '../src/modules/sessions/texts.ts';
import { closeCodeOf, connect, type RawReply, startTestDaemon, type TestDaemon } from './helpers.ts';

let td: TestDaemon;
before(async () => {
  td = await startTestDaemon();
});
after(async () => {
  await td.stop();
});

test('the server serves the web index and /healthz', async () => {
  const h = await fetch(`${td.url}/healthz`).then((r) => r.json());
  assert.equal(h.ok, true);
  const res = await fetch(`${td.url}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  const head = await fetch(`${td.url}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), res.headers.get('content-type'));
  assert.equal(await head.text(), '');
});

test('the web libraries come from the installed packages, and only the inline scripts of the page itself are allowed', async () => {
  for (const name of ['marked.esm.js', 'purify.es.mjs', 'highlight.esm.js']) {
    const res = await fetch(`${td.url}/vendor/${name}`);
    assert.equal(res.status, 200, name);
    assert.match(res.headers.get('content-type') ?? '', /^text\/javascript/, name);
    assert.ok((await res.text()).length > 1000, name);
  }
  for (const name of ['other.js', '__proto__', '../package.json'])
    assert.equal((await fetch(`${td.url}/vendor/${name}`)).status, 404, name);
  const html = await fetch(`${td.url}/`).then((r) => r.text());
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => String(m[1]));
  assert.equal(inline.length, 2, 'the import map and what starts the app');
  const csp = (await fetch(`${td.url}/`)).headers.get('content-security-policy') ?? '';
  const allowed = inline.map((text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`).join(' ');
  assert.ok(csp.includes(`script-src 'self' ${allowed};`), csp);
  assert.doesNotMatch(csp, /unsafe-inline'[^;]*;\s*img-src/);
});

test('static path traversal is blocked', async () => {
  // one level up from web/ is the package root: its package.json exists, so only the guard stands between it and a 200
  const res = await fetch(`${td.url}/..%2fpackage.json`);
  assert.equal(res.status, 403);
  assert.equal(await res.text(), '');
  assert.equal((await fetch(`${td.url}/..%2f..%2f..%2fetc%2fhosts`)).status, 403);
});

test('a broken percent-encoding is a bad request, not a server error', async () => {
  assert.equal((await fetch(`${td.url}/%E0%A4%A`)).status, 400);
  assert.equal((await fetch(`${td.url}/preview/${'a'.repeat(24)}/%zz`)).status, 400);
});

test('valid token authenticates and hello lists ops', async () => {
  const c = await connect(td);
  const hello = await c.request('hello');
  assert.equal(hello.protocol, 1);
  assert.ok(hello.capabilities.includes('store.get'));
  c.close();
});

test('wrong token closes with 4001', async () => {
  assert.equal(await closeCodeOf(td.wsUrl, { send: { op: 'auth', token: 'nope' } }), 4001);
});

test('wrong origin is rejected with 403', async () => {
  assert.equal(await closeCodeOf(td.wsUrl, { origin: 'https://evil.example' }), 403);
});

test('the loopback origins of the port actually listened on are allowed, also when the config names another port', async () => {
  assert.notEqual(td.app.config.port, td.port);
  assert.ok(!td.app.config.allowedOrigins.some((o) => o.endsWith(`:${td.port}`)));
  // past the origin check the socket opens, and the wrong token then closes it with 4001
  for (const origin of [`http://127.0.0.1:${td.port}`, `http://localhost:${td.port}`])
    assert.equal(await closeCodeOf(td.wsUrl, { origin, send: { op: 'auth', token: 'nope' } }), 4001);
  assert.equal(await closeCodeOf(td.wsUrl, { origin: `http://127.0.0.1:${td.port + 1}` }), 403);
});

test('no auth within the auth time limit closes with 4001; an auth frame in time is accepted', async () => {
  // a second listener on the same app, with the limit shortened from AUTH_TIMEOUT_MS
  const quick = await startServer(td.app, { port: 0, host: '127.0.0.1', mainToken: () => td.token, authTimeoutMs: 100 });
  try {
    const url = `ws://127.0.0.1:${quick.port}/ws`;
    const started = Date.now();
    assert.equal(await closeCodeOf(url, { send: null }), 4001);
    assert.ok(Date.now() - started < 2000, 'it is the injected limit that closed it');
    const c = await connect({ ...td, wsUrl: url });
    assert.deepEqual(await c.request('store.get', { key: 'nothing' }), { value: null });
    c.close();
  } finally {
    await quick.close();
  }
  assert.equal(AUTH_TIMEOUT_MS, 5000);
});

test('unknown op and bad params return typed errors', async () => {
  const c = await connect(td);
  assert.equal((await c.raw('nope.nope')).error?.code, 'not_found');
  assert.equal((await c.raw('store.get', { key: 5 })).error?.code, 'bad_request');
  assert.equal((await c.raw('store.get', { key: 'a', extra: 1 })).error?.code, 'bad_request');
  c.close();
});

test('a param named like an Object.prototype member is still an unknown property', () => {
  const schema = S.obj({ key: S.str() });
  assert.equal(validate(schema, { key: 'a' }), null);
  for (const name of ['constructor', 'toString', 'hasOwnProperty'])
    assert.equal(validate(schema, { key: 'a', [name]: 1 }), `params.${name}: unknown property`);
});

test('params are nested: an `id` param reaches the op, flat params are rejected', async () => {
  const c = await connect(td);
  const theme = await c.request('themes.get', { id: 'default-light' });
  assert.equal(theme.id, 'default-light');
  assert.ok(theme.tokens['font-mono'], 'extends chain resolved');
  const flat = await new Promise<RawReply>((res) => {
    c.ws.once('message', (m) => res(JSON.parse(String(m))));
    c.ws.send(JSON.stringify({ id: 999, op: 'store.get', key: 'x' }));
  });
  assert.equal(flat.error?.code, 'bad_request');
  c.close();
});

test('the store sets, gets, lists and deletes values', async () => {
  const c = await connect(td);
  await c.request('store.set', { key: 'ui.sidebar', value: { open: true } });
  assert.deepEqual((await c.request('store.get', { key: 'ui.sidebar' })).value, { open: true });
  assert.deepEqual(await c.request('store.list', { prefix: 'ui.' }), ['ui.sidebar']);
  await c.request('store.delete', { key: 'ui.sidebar' });
  assert.equal((await c.request('store.get', { key: 'ui.sidebar' })).value, null);
  c.close();
});

test('store.list takes the prefix literally: _, % and \\ are not wildcards', async () => {
  const c = await connect(td);
  const keys = ['lit_a.one', 'litXa.two', 'lit%b.one', 'litZZb.two', 'lit\\c.one', 'lit'];
  for (const key of keys) await c.request('store.set', { key, value: 1 });
  assert.deepEqual(await c.request('store.list', { prefix: 'lit_a.' }), ['lit_a.one']);
  assert.deepEqual(await c.request('store.list', { prefix: 'lit%b' }), ['lit%b.one']);
  assert.deepEqual(await c.request('store.list', { prefix: 'lit\\' }), ['lit\\c.one']);
  assert.equal((await c.request('store.list', { prefix: 'lit' })).length, keys.length);
  for (const key of keys) await c.request('store.delete', { key });
  c.close();
});

test('a fresh install is in English, also on a Dutch system, until the user picks another language', async () => {
  const saved = process.env.LANG;
  const c = await connect(td);
  try {
    process.env.LANG = 'nl_NL.UTF-8';
    assert.equal((await c.request('settings.get')).language, 'en');
    const p = c.waitEvent('settings.updated');
    await c.request('settings.update', { language: 'nl' });
    assert.equal((await p).settings.language, 'nl');
    assert.equal((await c.request('settings.get')).language, 'nl');
    await c.request('settings.update', { language: 'en' });
  } finally {
    if (saved === undefined) delete process.env.LANG;
    else process.env.LANG = saved;
    c.close();
  }
});

test('settings.update takes the compaction settings, and a threshold only from 50 to 95 percent', async () => {
  const c = await connect(td);
  try {
    const next = await c.request('settings.update', { autoCompact: false, autoCompactPercent: 60 });
    assert.equal(next.autoCompact, false);
    assert.equal(next.autoCompactPercent, 60);
    for (const autoCompactPercent of [49, 96, 70.5])
      assert.equal((await c.raw('settings.update', { autoCompactPercent })).error?.code, 'bad_request', String(autoCompactPercent));
    assert.equal((await c.request('settings.get')).autoCompactPercent, 60);
  } finally {
    await c.request('settings.update', { autoCompact: true, autoCompactPercent: 80 });
    c.close();
  }
});

test('a fresh config gets the default local profile and an existing config keeps its own', () => {
  assert.deepEqual(defaultConfig().profiles, [{ id: 'local', label: 'Local', type: 'ollama', color: 4 }]);
  const home = mkdtempSync(join(tmpdir(), 'ezai-config-'));
  const saved = process.env.EZAI_HOME;
  process.env.EZAI_HOME = home;
  try {
    const existing = { profiles: [{ id: 'ollama', label: 'Ollama', type: 'ollama', color: 4 }] };
    writeFileSync(join(home, 'config.json'), JSON.stringify(existing));
    assert.deepEqual(loadConfig().profiles, existing.profiles);
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')), existing);
  } finally {
    if (saved === undefined) delete process.env.EZAI_HOME;
    else process.env.EZAI_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});

test("a value too large for the store is the caller's mistake, not an error of the daemon", async () => {
  const c = await connect(td);
  await assert.rejects(c.request('store.set', { key: 'big', value: 'x'.repeat(1_000_001) }), /bad_request: value too large/);
  assert.equal((await c.request('store.get', { key: 'big' })).value, null);
  c.close();
});

test('settings that someone wrote to the store by hand are only taken over where they are valid', async () => {
  const c = await connect(td);
  const before = await c.request('store.get', { key: 'settings' });
  try {
    await c.request('store.set', {
      key: 'settings',
      value: { language: 'fr', theme: 7, approvalTimeoutSec: 'soon', defaultProfileId: 'x', autoCompact: 'yes', autoCompactPercent: 99 },
    });
    assert.deepEqual(await c.request('settings.get'), {
      language: 'en',
      theme: 'default-dark',
      approvalTimeoutSec: null,
      autoCompact: true,
      autoCompactPercent: 80,
    });
    await c.request('store.set', { key: 'settings', value: 'not an object' });
    assert.deepEqual(await c.request('settings.get'), {
      language: 'en',
      theme: 'default-dark',
      approvalTimeoutSec: null,
      autoCompact: true,
      autoCompactPercent: 80,
    });
    await c.request('store.set', {
      key: 'settings',
      value: { language: 'en', theme: 'paper', approvalTimeoutSec: 30, autoCompact: false, autoCompactPercent: 60 },
    });
    assert.deepEqual(await c.request('settings.get'), {
      language: 'en',
      theme: 'paper',
      approvalTimeoutSec: 30,
      autoCompact: false,
      autoCompactPercent: 60,
    });
  } finally {
    if (before.value === null) await c.request('store.delete', { key: 'settings' });
    else await c.request('store.set', { key: 'settings', value: before.value });
    c.close();
  }
});

test('an allowed origin is read the way a browser writes its Origin header', () => {
  const before = process.env.EZAI_HOME;
  const home = mkdtempSync(join(tmpdir(), 'ezai-origins-'));
  process.env.EZAI_HOME = home;
  try {
    const written = [
      'https://my-mac.tailnet.ts.net/',
      'https://My-Mac.Tailnet.ts.net:443',
      'http://127.0.0.1:7777',
      'my-mac.ts.net:443',
      'null',
    ];
    writeFileSync(join(home, 'config.json'), JSON.stringify({ allowedOrigins: written }));
    // an entry that is no http(s) origin stays as written, so it matches nothing; it never becomes "null"
    assert.deepEqual(loadConfig().allowedOrigins, [
      'https://my-mac.tailnet.ts.net',
      'https://my-mac.tailnet.ts.net',
      'http://127.0.0.1:7777',
      'my-mac.ts.net:443',
      'null',
    ]);
  } finally {
    process.env.EZAI_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a config file with a wrong field is refused with the file and the field in the message', () => {
  const file = '/somewhere/config.json';
  assert.deepEqual(parseConfig('{"port": 8080, "future": {"x": 1}}', file), { port: 8080, future: { x: 1 } });
  assert.throws(() => parseConfig('{"port": "8080"}', file), /\/somewhere\/config\.json is invalid: config\.port: expected number/);
  assert.throws(() => parseConfig('{"fileRoots": "~/Projects"}', file), /config\.fileRoots: expected array/);
  assert.throws(() => parseConfig('{"allowedOrigins": [1]}', file), /config\.allowedOrigins\[0\]: expected string/);
  assert.throws(
    () => parseConfig('{"profiles": [{"id": "a", "label": "A", "type": "gpt", "color": 1}]}', file),
    /config\.profiles\[0\]\.type/,
  );
  assert.throws(() => parseConfig('[]', file), /config: expected object/);
  assert.throws(() => parseConfig('{"port": 80', file), /\/somewhere\/config\.json is not valid JSON/);
});

test('crash policy: an unhandled rejection is logged and the daemon keeps running; an uncaught exception stops it and exits 1', async () => {
  const source = new EventEmitter();
  const errors: string[] = [];
  const exits: number[] = [];
  let stops = 0;
  const exited = new Promise<void>((resolve) => {
    installCrashPolicy({
      source,
      log: { info() {}, warn() {}, error: (m, extra) => errors.push(`${m} ${JSON.stringify(extra)}`) },
      stop: async () => {
        stops++;
      },
      exit: (code) => {
        exits.push(code);
        resolve();
      },
    });
  });
  source.emit('unhandledRejection', new Error('side task failed'));
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? '', /unhandled promise rejection.*side task failed/);
  assert.deepEqual([stops, exits], [0, []]);
  source.emit('uncaughtException', new Error('broken callback'));
  await exited;
  assert.match(errors[1] ?? '', /uncaught exception.*broken callback/);
  assert.deepEqual([stops, exits], [1, [1]]);
});

test('migrate leaves applied migrations it does not know alone, so older code runs on a newer database (rollback after an update)', () => {
  const db = openDb(join(td.home, 'rollback.db'));
  const known = [{ name: 'thing_001', sql: 'CREATE TABLE thing (id TEXT PRIMARY KEY)' }];
  // a newer version was here: it knew one migration more
  migrate(db, [...known, { name: 'thing_002', sql: 'ALTER TABLE thing ADD COLUMN extra TEXT' }]);
  db.prepare('INSERT INTO thing (id, extra) VALUES (?, ?)').run('a', 'from the newer version');
  // the older code starts on that database: no error, nothing re-run, nothing removed
  migrate(db, known);
  migrate(db, known);
  assert.deepEqual(
    rows<{ name: string }>(db, 'SELECT name FROM _migrations ORDER BY name').map((r) => r.name),
    ['thing_001', 'thing_002'],
  );
  assert.deepEqual(
    rows<{ id: string; extra: string }>(db, 'SELECT id, extra FROM thing').map((r) => [r.id, r.extra]),
    [['a', 'from the newer version']],
  );
  db.close();
});

test('stop hooks are told why the daemon stops, last registered first; the default is a stop for good', async () => {
  for (const [mode, expected] of [
    [undefined, 'stop'],
    ['detach', 'detach'],
  ] as const) {
    const other = await startTestDaemon();
    const seen: string[] = [];
    other.app.onStop((m) => {
      seen.push(`first ${m}`);
    });
    other.app.onStop((m) => {
      seen.push(`second ${m}`);
    });
    await other.app.stop(mode);
    assert.deepEqual(seen, [`second ${expected}`, `first ${expected}`]);
    await other.stop();
  }
});

test('outside macOS, tokens live in a private file in the ezAI home', { skip: process.platform === 'darwin' }, async () => {
  const before = process.env.EZAI_SECRETS;
  delete process.env.EZAI_SECRETS;
  try {
    const s = createSecrets();
    await s.set('keychain:ezai/x', 'tok');
    assert.equal(await s.get('keychain:ezai/x'), 'tok');
    assert.equal(statSync(join(ezaiHome(), 'secrets.json')).mode & 0o777, 0o600);
  } finally {
    if (before !== undefined) process.env.EZAI_SECRETS = before;
  }
});

test('a keychain that cannot be read is an error, not an account without a token', { skip: process.platform !== 'darwin' }, async () => {
  // a stand-in for macOS `security`: it exits with the code that is the account name
  const bin = mkdtempSync(join(tmpdir(), 'ezai-security-'));
  writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit "$5"\n');
  chmodSync(join(bin, 'security'), 0o755);
  const before = { path: process.env.PATH, secrets: process.env.EZAI_SECRETS };
  process.env.PATH = `${bin}${delimiter}${before.path ?? ''}`;
  delete process.env.EZAI_SECRETS;
  try {
    const secrets = createSecrets();
    // 44: the item does not exist
    assert.equal(await secrets.get('keychain:ezai/44'), null);
    // 36: the keychain is locked and may not ask
    await assert.rejects(secrets.get('keychain:ezai/36'), /the keychain could not be read \(36\)/);
    assert.equal(await secrets.has('keychain:ezai/0'), true);
    assert.equal(await secrets.has('keychain:ezai/44'), false);
    await assert.rejects(secrets.has('keychain:ezai/36'), /the keychain could not be read \(36\)/);
  } finally {
    process.env.PATH = before.path;
    if (before.secrets !== undefined) process.env.EZAI_SECRETS = before.secrets;
    rmSync(bin, { recursive: true, force: true });
  }
});

test('an account whose token cannot be checked is not listed as signed out', async () => {
  const c = await connect(td);
  td.app.config.profiles.push({ id: 'locked', label: 'Locked', type: 'claude', color: 1, secretRef: 'keychain:ezai/locked' });
  const has = td.app.secrets.has;
  td.app.secrets.has = async () => {
    throw new Error('the keychain could not be read (36)');
  };
  try {
    assert.equal((await c.request('profiles.get', { id: 'locked' })).hasSecret, true);
    td.app.secrets.has = has;
    assert.equal((await c.request('profiles.get', { id: 'locked' })).hasSecret, false);
  } finally {
    td.app.secrets.has = has;
    td.app.config.profiles.pop();
    c.close();
  }
});

test('the config is replaced in one step, private, and leaves no temporary file', () => {
  const home = mkdtempSync(join(tmpdir(), 'ezai-config-'));
  const saved = process.env.EZAI_HOME;
  process.env.EZAI_HOME = home;
  try {
    const config = defaultConfig(1234);
    saveConfig(config);
    saveConfig({ ...config, bind: '::1' });
    assert.deepEqual(readdirSync(home), ['config.json']);
    assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600);
    assert.equal(loadConfig().bind, '::1');
  } finally {
    if (saved === undefined) delete process.env.EZAI_HOME;
    else process.env.EZAI_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a daemon is reached on the address it is bound to', () => {
  assert.equal(localUrl({ bind: '127.0.0.1', port: 7777 }), 'http://127.0.0.1:7777');
  assert.equal(localUrl({ bind: '::1', port: 7777 }), 'http://[::1]:7777');
  assert.equal(localUrl({ bind: '::1', port: 7777 }, 'ws'), 'ws://[::1]:7777');
  assert.equal(localUrl({ bind: 'localhost', port: 1 }), 'http://localhost:1');
  assert.equal(localUrl({ bind: '0.0.0.0', port: 1 }), 'http://127.0.0.1:1');
  assert.equal(localUrl({ bind: '::', port: 1 }), 'http://[::1]:1');
});

test('a note the daemon writes into a transcript exists in every language', () => {
  assert.match(text('en', 'restarted'), /^ezAI restarted while this turn was running/);
  assert.match(text('nl', 'restarted'), /^ezAI is herstart/);
  for (const key of ['restarted', 'interruptedAgain', 'interruptedByUpdate', 'switchedAfterRefusal'] as const)
    assert.notEqual(text('nl', key), text('en', key), key);
});
