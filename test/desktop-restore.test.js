import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import guards from '../desktop/guards.cjs';
import restore from '../desktop/restore.cjs';

const {
  COOKIES_MAX_AGE,
  MAX_SESSIONS,
  TABS_MAX_AGE,
  appAddress,
  cookieToSet,
  nextSeq,
  parseTabs,
  restoreSessionCookies,
  routeOf,
  saveSessionCookies,
  serializeTabs,
  sessionEntry,
  writePrivate,
} = restore;
const DAEMON = 'http://127.0.0.1:7777';
const NOW = 1_800_000_000_000;

test('tabs: what is saved comes back the same, blank and non-web pages as blank tabs', () => {
  const e = sessionEntry(
    {
      active: 't2',
      tabs: [
        { id: 't1', url: 'https://a.example/x?y=1', title: 'A' },
        { id: 't2', url: 'about:blank', title: '' },
        { id: 'c3', url: 'file:///etc/passwd', title: 'f' },
      ],
    },
    NOW,
  );
  assert.deepEqual(e, {
    active: 't2',
    at: NOW,
    tabs: [
      { id: 't1', url: 'https://a.example/x?y=1', title: 'A' },
      { id: 't2', url: '', title: '' },
      { id: 'c3', url: '', title: 'f' },
    ],
  });
  if (!e) throw new Error('no entry');
  const back = parseTabs(serializeTabs({ route: '/s/abc', sessions: new Map([['abc', e]]) }), NOW + 1000);
  assert.equal(back.route, '/s/abc');
  assert.deepEqual(back.sessions.get('abc'), e);
  assert.equal(sessionEntry({ active: null, tabs: [] }, NOW), null);
});

test('tabs: malformed, old and excess entries are dropped; the tabs per session are capped', () => {
  for (const text of ['', 'not json', 'null', '[]', '{"sessions":5}']) assert.equal(parseTabs(text, NOW).sessions.size, 0, text);
  const many = Array.from({ length: guards.MAX_TABS + 5 }, (_, i) => ({ id: `t${i + 1}`, url: `https://x.example/${i}`, title: '' }));
  const sessions = {
    fresh: { at: NOW - 1000, active: 'nope', tabs: many },
    old: { at: NOW - TABS_MAX_AGE - 1, active: 't1', tabs: [{ id: 't1', url: 'https://o.example/', title: '' }] },
    bad: {
      at: NOW,
      active: 'x',
      tabs: [
        { id: '../x', url: 'https://b.example/' },
        { id: 't1', url: 'javascript:alert(1)' },
      ],
    },
    empty: { at: NOW, tabs: [] },
  };
  const out = parseTabs(JSON.stringify({ route: 'http://evil.example/', sessions }), NOW);
  assert.equal(out.route, null);
  assert.deepEqual([...out.sessions.keys()].sort(), ['bad', 'fresh']);
  assert.equal(out.sessions.get('fresh')?.tabs.length, guards.MAX_TABS);
  assert.equal(out.sessions.get('fresh')?.active, 't1');
  assert.deepEqual(out.sessions.get('bad')?.tabs, [{ id: 't1', url: '', title: '' }]);

  const lots = Object.fromEntries(
    Array.from({ length: MAX_SESSIONS + 10 }, (_, i) => [`s${i}`, { at: NOW - i, active: 't1', tabs: [{ id: 't1', url: '' }] }]),
  );
  const capped = parseTabs(JSON.stringify({ sessions: lots }), NOW);
  assert.equal(capped.sessions.size, MAX_SESSIONS);
  assert.ok(capped.sessions.has('s0') && !capped.sessions.has(`s${MAX_SESSIONS}`), 'the sessions used last are kept');
});

test('nextSeq: new tab ids continue after the restored ones', () => {
  assert.equal(nextSeq(['t1', 'c7', 't3', 'main', 'h2']), 7);
  assert.equal(nextSeq([]), 0);
});

test('routeOf and appAddress: the page shown last comes back, never with a token or for another origin', () => {
  assert.equal(routeOf(`${DAEMON}/#/s/abc`, DAEMON), '/s/abc');
  assert.equal(routeOf(`${DAEMON}/#/files?path=a&token=secret`, DAEMON), '/files?path=a');
  assert.equal(routeOf(`${DAEMON}/#/s/abc?token=secret`, DAEMON), '/s/abc');
  assert.equal(routeOf(`${DAEMON}/`, DAEMON), null);
  assert.equal(routeOf('http://127.0.0.1:7778/#/s/abc', DAEMON), null);
  assert.equal(appAddress(DAEMON, null, 'a b'), `${DAEMON}/#token=a%20b`);
  assert.equal(appAddress(DAEMON, '/s/abc', 'tk'), `${DAEMON}/#/s/abc?token=tk`);
  assert.equal(appAddress(DAEMON, '/files?path=a', 'tk'), `${DAEMON}/#/files?path=a&token=tk`);
  assert.equal(appAddress(DAEMON, '/s/abc', ''), `${DAEMON}/#/s/abc`);
  assert.equal(appAddress(DAEMON, 'evil', ''), `${DAEMON}/`);
});

test('cookieToSet: host-only cookies stay host-only; flags and SameSite are kept; no expiry is added', () => {
  assert.deepEqual(
    cookieToSet({
      name: 'a',
      value: '1',
      domain: 'app.example',
      hostOnly: true,
      path: '/x',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
    }),
    { url: 'https://app.example/x', name: 'a', value: '1', path: '/x', secure: true, httpOnly: true, sameSite: 'lax' },
  );
  assert.deepEqual(cookieToSet({ name: 'b', value: '2', domain: '.example.com', hostOnly: false, path: '/', sameSite: 'bogus' }), {
    url: 'http://example.com/',
    name: 'b',
    value: '2',
    path: '/',
    domain: '.example.com',
  });
  assert.equal(cookieToSet({ name: 'c', value: '3', domain: '' }), null);
});

test('session cookies: only those without an expiry are written, and come back as session cookies from a fresh file', async () => {
  /** @type {import('../desktop/restore.cjs').CookieLike[]} */
  const jar = [
    {
      name: 's',
      value: 'v1',
      domain: 'app.example',
      hostOnly: true,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'strict',
      session: true,
    },
    { name: 'p', value: 'v2', domain: '.example.com', path: '/', session: false, expirationDate: NOW / 1000 + 3600 },
    {
      name: 'd',
      value: 'v3',
      domain: '.example.com',
      hostOnly: false,
      path: '/a',
      session: true,
      sameSite: 'no_restriction',
      secure: true,
    },
  ];
  let file = '';
  assert.equal(await saveSessionCookies({ get: async () => jar }, (t) => (file = t), NOW), 2);
  assert.ok(!file.includes('v2'));

  /** @type {object[]} */
  const restored = [];
  let removed = 0;
  const n = await restoreSessionCookies(
    { set: async (d) => void restored.push(d) },
    () => file,
    () => removed++,
    NOW + 60_000,
  );
  assert.equal(n, 2);
  assert.equal(removed, 1);
  assert.deepEqual(restored, [
    { url: 'https://app.example/', name: 's', value: 'v1', path: '/', secure: true, httpOnly: true, sameSite: 'strict' },
    { url: 'https://example.com/a', name: 'd', value: 'v3', path: '/a', domain: '.example.com', secure: true, sameSite: 'no_restriction' },
  ]);
  for (const d of restored) assert.ok(!('expirationDate' in d));
});

test('session cookies: nothing is written without any; a stale, future or broken file sets nothing and is removed', async () => {
  let wrote = false;
  assert.equal(await saveSessionCookies({ get: async () => [] }, () => (wrote = true), NOW), 0);
  assert.equal(wrote, false);
  const file = (/** @type {number} */ at) =>
    JSON.stringify({ v: 1, at, cookies: [{ url: 'https://a.example/', name: 'x', value: 'y', path: '/' }] });
  for (const text of [file(NOW - COOKIES_MAX_AGE - 1), file(NOW + 3600_000), 'nope', '{"at":1}']) {
    let set = 0,
      removed = 0;
    const n = await restoreSessionCookies(
      { set: async () => void set++ },
      () => text,
      () => removed++,
      NOW,
    );
    assert.deepEqual([n, set, removed], [0, 0, 1], text);
  }
  let removed = 0;
  assert.equal(
    await restoreSessionCookies(
      { set: async () => {} },
      () => '',
      () => removed++,
      NOW,
    ),
    0,
  );
  assert.equal(removed, 0);
});

test('session cookies: one the jar refuses does not stop the others', async () => {
  const text = JSON.stringify({
    v: 1,
    at: NOW,
    cookies: [
      { url: 'https://a.example/', name: 'bad', value: 'x', path: '/' },
      { url: 'https://a.example/', name: 'ok', value: 'y', path: '/' },
    ],
  });
  /** @type {string[]} */
  const names = [];
  const n = await restoreSessionCookies(
    {
      set: async (d) => {
        if (d.name === 'bad') throw new Error('refused');
        names.push(d.name);
      },
    },
    () => text,
    () => {},
    NOW,
  );
  assert.equal(n, 1);
  assert.deepEqual(names, ['ok']);
});

test('writePrivate: the file is owner-only and replaces the old one whole', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ezai-restore-'));
  try {
    const p = join(dir, 'f.json');
    writeFileSync(p, 'old', { mode: 0o644 });
    writeFileSync(`${p}.tmp`, 'leftover');
    writePrivate(p, '{"a":1}');
    assert.equal(readFileSync(p, 'utf8'), '{"a":1}');
    if (process.platform !== 'win32') assert.equal(statSync(p).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
