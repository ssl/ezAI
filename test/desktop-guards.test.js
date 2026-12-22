import assert from 'node:assert/strict';
import { test } from 'node:test';
import guards from '../desktop/guards.cjs';

const {
  MAX_TABS,
  activateTab,
  allowPermission,
  cdpSwitches,
  dropTab,
  isAppFrame,
  isAppUrl,
  isPreload,
  isExternalUrl,
  loadApp,
  mayOpenTab,
  normUrl,
  stageRect,
  tokenFor,
} = guards;
const DAEMON = 'http://127.0.0.1:7777';

test('isExternalUrl: only web and mail links go to the operating system', () => {
  for (const url of ['https://example.com/a?b=c', 'http://example.com', 'HTTPS://EXAMPLE.COM', 'mailto:someone@example.com']) {
    assert.equal(isExternalUrl(url), true, url);
  }
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'smb://server/share',
    'vscode://file/tmp/x',
    'ms-msdt:/id',
    'data:text/html,x',
    'about:blank',
    'not a url',
    '',
  ]) {
    assert.equal(isExternalUrl(url), false, url);
  }
});

test('isAppUrl: the daemon origin, whatever the path, query or hash', () => {
  for (const url of [DAEMON, `${DAEMON}/`, `${DAEMON}/index.html?x=1`, `${DAEMON}/#token=abc`]) {
    assert.equal(isAppUrl(url, DAEMON), true, url);
  }
  // a daemon URL with a trailing slash or path is the same origin
  assert.equal(isAppUrl(`${DAEMON}/x`, `${DAEMON}/`), true);
});

test('isAppUrl: a URL that only starts with the daemon URL is not the app', () => {
  for (const url of [
    'http://127.0.0.1:7777@evil.example/',
    'http://127.0.0.1:7777.evil.example/',
    'http://127.0.0.1:77778/',
    'https://127.0.0.1:7777/',
    'http://localhost:7777/',
    'https://evil.example/?http://127.0.0.1:7777',
    'file:///tmp/x.html',
    'not a url',
    '',
  ]) {
    assert.equal(isAppUrl(url, DAEMON), false, url);
  }
});

test('isAppUrl: an unusable daemon URL matches nothing', () => {
  assert.equal(isAppUrl('http://127.0.0.1:7777/', 'nonsense'), false);
  // opaque origins all read "null"; they must not match each other
  assert.equal(isAppUrl('file:///tmp/a.html', 'file:///tmp/b.html'), false);
});

test('normUrl: a URL stays, a host gets a scheme, the rest is a search', () => {
  assert.equal(normUrl(' https://example.com/a '), 'https://example.com/a');
  assert.equal(normUrl('about:blank'), 'about:blank');
  assert.equal(normUrl('localhost:3000/x'), 'http://localhost:3000/x');
  assert.equal(normUrl('127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(normUrl('example.com/path'), 'https://example.com/path');
  assert.equal(normUrl('how to exit vim'), 'https://duckduckgo.com/?q=how%20to%20exit%20vim');
  // other schemes never reach loadURL as they are
  assert.equal(normUrl('file:///etc/passwd'), 'https://duckduckgo.com/?q=file%3A%2F%2F%2Fetc%2Fpasswd');
  assert.equal(normUrl('javascript:alert(1)'), 'https://duckduckgo.com/?q=javascript%3Aalert(1)');
  assert.equal(normUrl(undefined), 'https://duckduckgo.com/?q=');
});

test('stageRect: four finite numbers of at least 2 px, or null', () => {
  assert.deepEqual(stageRect({ x: 10.5, y: 20, width: 300, height: 200, extra: 1 }), { x: 10.5, y: 20, width: 300, height: 200 });
  for (const value of [
    null,
    undefined,
    'rect',
    42,
    {},
    { x: 0, y: 0, width: 1, height: 200 },
    { x: 0, y: 0, width: 200, height: 1 },
    { x: '0', y: 0, width: 200, height: 200 },
    { x: 0, y: 0, width: '200', height: '200' },
    { x: Number.NaN, y: 0, width: 200, height: 200 },
    { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 200 },
  ]) {
    assert.equal(stageRect(value), null, JSON.stringify(value));
  }
});

test('isAppFrame: only the top frame of the app window on a daemon page may use the IPC channels', () => {
  assert.equal(isAppFrame({ url: `${DAEMON}/#/s/abc`, parent: null }, DAEMON), true);
  // a frame inside the app window, even one showing the daemon
  assert.equal(isAppFrame({ url: `${DAEMON}/`, parent: { url: `${DAEMON}/` } }, DAEMON), false);
  // the app window on a page that is not the daemon's
  for (const url of ['https://evil.example/', 'http://127.0.0.1:7777@evil.example/', 'about:blank', 'file:///tmp/x.html', '']) {
    assert.equal(isAppFrame({ url, parent: null }, DAEMON), false, url);
  }
  // the frame was gone when the message arrived
  assert.equal(isAppFrame(null, DAEMON), false);
  assert.equal(isAppFrame(undefined, DAEMON), false);
});

test('allowPermission: the app window gets what the web app uses, for the daemon origin only', () => {
  for (const permission of ['clipboard-sanitized-write', 'notifications']) {
    assert.equal(allowPermission('app', permission, `${DAEMON}/`, DAEMON), true, permission);
    assert.equal(allowPermission('app', permission, DAEMON, DAEMON), true, permission);
    assert.equal(allowPermission('app', permission, 'https://evil.example/', DAEMON), false, permission);
    assert.equal(allowPermission('app', permission, '', DAEMON), false, permission);
  }
  for (const permission of ['media', 'geolocation', 'clipboard-read', 'openExternal', 'display-capture', 'usb', 'fullscreen', 'unknown']) {
    assert.equal(allowPermission('app', permission, `${DAEMON}/`, DAEMON), false, permission);
  }
});

test('allowPermission: the app may record sound for speech to text, never video, and a site in a view never', () => {
  assert.equal(allowPermission('app', 'media', `${DAEMON}/`, DAEMON, ['audio']), true);
  assert.equal(allowPermission('app', 'media', `${DAEMON}/`, DAEMON, ['audio', 'video']), false);
  assert.equal(allowPermission('app', 'media', `${DAEMON}/`, DAEMON, ['video']), false);
  assert.equal(allowPermission('app', 'media', `${DAEMON}/`, DAEMON, ['unknown']), false);
  assert.equal(allowPermission('app', 'media', 'https://evil.example/', DAEMON, ['audio']), false);
  assert.equal(allowPermission('browser', 'media', 'https://example.com/', DAEMON, ['audio']), false);
});

test('allowPermission: a site in a browser view may copy, nothing else', () => {
  assert.equal(allowPermission('browser', 'clipboard-sanitized-write', 'https://example.com/', DAEMON), true);
  for (const permission of [
    'notifications',
    'media',
    'geolocation',
    'clipboard-read',
    'openExternal',
    'display-capture',
    'local-network-access',
    'loopback-network',
    'hid',
    'serial',
    'usb',
    'unknown',
  ]) {
    assert.equal(allowPermission('browser', permission, 'https://example.com/', DAEMON), false, permission);
    // the daemon's own pages get no more in a browser view than any other site
    assert.equal(allowPermission('browser', permission, `${DAEMON}/`, DAEMON), false, permission);
  }
});

/** @returns {Map<string, import('../desktop/guards.cjs').TabMeta>} one session `s1` with tabs t1 (active) and t2 */
const oneSession = () => new Map([['s1', { order: ['t1', 't2'], active: 't1', rect: null, seq: 2 }]]);

test('activateTab: switches to a known tab; an unknown session or tab changes nothing and creates nothing', () => {
  const metas = oneSession();
  assert.equal(activateTab(metas, 's1', 't2'), true);
  assert.equal(metas.get('s1')?.active, 't2');
  assert.equal(activateTab(metas, 's1', 'nope'), false);
  assert.equal(metas.get('s1')?.active, 't2');
  assert.equal(activateTab(metas, 'unknown', 't1'), false);
  assert.deepEqual([...metas.keys()], ['s1']);
});

test('dropTab: closing the active tab activates the last one left; an unknown session stays unknown', () => {
  const metas = oneSession();
  assert.equal(dropTab(metas, 'unknown', 't1'), null);
  assert.deepEqual([...metas.keys()], ['s1']);
  assert.deepEqual(dropTab(metas, 's1', 't1'), { order: ['t2'], active: 't2', rect: null, seq: 2 });
  // a tab that is not there leaves the rest alone
  assert.deepEqual(dropTab(metas, 's1', 'nope'), { order: ['t2'], active: 't2', rect: null, seq: 2 });
  assert.deepEqual(dropTab(metas, 's1', 't2'), { order: [], active: null, rect: null, seq: 2 });
});

test('tokenFor: the token of the home folder goes to a daemon on this machine only; one given for the run goes where it was given for', () => {
  const local = () => 'home-token';
  for (const daemon of ['http://127.0.0.1:7777', 'http://localhost:7777', 'http://[::1]:7777', 'https://127.0.0.1']) {
    assert.equal(tokenFor(daemon, undefined, local), 'home-token', daemon);
  }
  for (const daemon of [
    'http://evil.example:7777',
    'https://ezai.example.com',
    'http://127.0.0.1:7777@evil.example/',
    'http://127.0.0.1.evil.example',
    'http://192.168.1.10:7777',
    'file:///127.0.0.1',
    'not a url',
    '',
  ]) {
    assert.equal(tokenFor(daemon, undefined, local), '', daemon);
    assert.equal(tokenFor(daemon, '', local), '', daemon);
  }
  assert.equal(tokenFor('https://ezai.example.com', 'given', local), 'given');
  assert.equal(tokenFor(DAEMON, 'given', local), 'given');
});

test('mayOpenTab: a page gets no more tabs for its session once it has MAX_TABS', () => {
  const tabs = (/** @type {number} */ n) => ({ order: Array.from({ length: n }, (_, i) => `t${i}`), active: 't0', rect: null, seq: n });
  assert.equal(mayOpenTab(undefined), true);
  assert.equal(mayOpenTab(tabs(MAX_TABS - 1)), true);
  assert.equal(mayOpenTab(tabs(MAX_TABS)), false);
  assert.equal(mayOpenTab(tabs(MAX_TABS + 5)), false);
});

test('cdpSwitches: the debugging port listens on this machine only and never accepts the origin of a web page', () => {
  const { set, remove } = cdpSwitches(9339);
  assert.deepEqual(Object.fromEntries(set), { 'remote-debugging-port': '9339', 'remote-debugging-address': '127.0.0.1' });
  // any value of this switch, `*` above all, would let web pages attach
  assert.deepEqual(remove, ['remote-allow-origins']);
  assert.equal(
    set.some(([name]) => name === 'remote-allow-origins'),
    false,
  );
});

test('loadApp: a load that fails is tried again for as long as the user says so', async () => {
  let loads = 0;
  let asked = 0;
  const failTwice = async () => {
    if (++loads < 3) throw new Error('ERR_CONNECTION_REFUSED');
  };
  const yes = async () => {
    asked++;
    return true;
  };
  assert.equal(await loadApp(failTwice, yes), true);
  assert.deepEqual([loads, asked], [3, 2], 'asked once per failure, and not after the load that worked');

  loads = 0;
  asked = 0;
  const no = async () => {
    asked++;
    return false;
  };
  assert.equal(await loadApp(failTwice, no), false);
  assert.deepEqual([loads, asked], [1, 1], 'a no ends it');
});

test('isPreload: prefetch and prerender requests are refused, ordinary loads are not', () => {
  assert.equal(isPreload({ 'Sec-Purpose': 'prefetch' }), true);
  assert.equal(isPreload({ 'sec-purpose': 'prefetch;prerender' }), true);
  assert.equal(isPreload({ 'Sec-Purpose': 'prefetch;anonymous-client-ip' }), true);
  assert.equal(isPreload({ Accept: 'text/html' }), false);
  assert.equal(isPreload({}), false);
});
