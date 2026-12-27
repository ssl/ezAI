import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import login from '../desktop/login.cjs';

const { chromePath, cookiesOf, createLogin } = login;

/** @param {string} name @param {string} domain @param {object} [more] */
const cookie = (name, domain, more = {}) => ({ name, value: 'v', domain, path: '/', expires: -1, secure: true, httpOnly: true, ...more });

test('the cookies of the site come along, of all its subdomains, and none of another site', () => {
  const all = [
    cookie('wide', '.example.co.uk'),
    cookie('host', 'app.example.co.uk'),
    cookie('sibling', 'api.example.co.uk'),
    cookie('other', '.other.co.uk'),
    cookie('lookalike', 'notexample.co.uk'),
    cookie('framed', '.example.co.uk', { partitionKey: { topLevelSite: 'https://other.co.uk' } }),
  ];
  assert.deepEqual(
    cookiesOf(all, ['app.example.co.uk']).map((c) => c.name),
    ['wide', 'host', 'sibling'],
  );
});

test('without a cookie for more than one host a site is that host only, so shared domains stay apart', () => {
  const all = [cookie('mine', 'me.github.io'), cookie('theirs', 'you.github.io')];
  assert.deepEqual(
    cookiesOf(all, ['me.github.io', '']).map((c) => c.name),
    ['mine'],
  );
});

test('a cookie keeps its reach, its flags and its end', () => {
  const [host, wide] = cookiesOf(
    [cookie('a', 'example.com', { sameSite: 'None' }), cookie('b', '.example.com', { expires: 2e9, secure: false })],
    ['example.com'],
  );
  assert.deepEqual(host, {
    url: 'https://example.com/',
    name: 'a',
    value: 'v',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'no_restriction',
  });
  assert.deepEqual(wide, {
    url: 'http://example.com/',
    name: 'b',
    value: 'v',
    path: '/',
    domain: '.example.com',
    httpOnly: true,
    sameSite: 'unspecified',
    expirationDate: 2e9,
  });
});

test('no Chrome, a page that is no website, and a program that is no Chrome each end it with a reason', async (t) => {
  const profile = mkdtempSync(join(tmpdir(), 'ezai-login-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  assert.equal(chromePath('win32', '/home/me'), null);
  assert.deepEqual(await createLogin({ chrome: () => null, profile }).start('https://example.com/'), { result: 'missing' });
  assert.deepEqual(await createLogin({ chrome: () => '/usr/bin/true', profile }).start('file:///etc/passwd'), { result: 'failed' });
  assert.deepEqual(await createLogin({ chrome: () => '/usr/bin/true', profile }).start('https://example.com/'), { result: 'failed' });
  assert.deepEqual(await createLogin({ chrome: () => '/nowhere/chrome', profile }).start('https://example.com/'), { result: 'failed' });
});

/**
 * A stand-in for Chrome that answers over the pipe: the user signs in, and then closes the window or quits.
 * @param {string} dir @param {'close' | 'quit'} how
 */
function fakeChrome(dir, how) {
  const path = join(dir, `chrome-${how}`);
  writeFileSync(
    path,
    `#!${process.execPath}
const { writeSync } = require('node:fs');
const say = (m) => writeSync(4, JSON.stringify(m) + '\\0');
const target = (url) => ({ targetId: 'main', type: 'page', url });
let cookies = [{ name: 'old', value: '1', domain: 'site.test', path: '/', expires: -1 }];
let rest = '';
new (require('node:net').Socket)({ fd: 3 }).setEncoding('utf8').on('data', (d) => {
  const frames = (rest + d).split('\\0');
  rest = frames.pop();
  for (const { id, method } of frames.map((f) => JSON.parse(f))) {
    if (method === 'Storage.clearCookies') cookies = [];
    say({ id, result: method === 'Target.getTargets' ? { targetInfos: [target('about:blank')] } : method === 'Target.attachToTarget' ? { sessionId: 's' } : method === 'Storage.getCookies' ? { cookies } : {} });
    if (method === 'Browser.close') process.exit(0);
    if (method !== 'Target.detachFromTarget') continue;
    cookies = [{ name: 'login', value: 'yes', domain: 'site.test', path: '/', expires: -1 }, { name: 'sso', value: 'x', domain: 'login.test', path: '/', expires: -1 }];
    setTimeout(() => say({ method: 'Target.targetInfoChanged', params: { targetInfo: target('https://site.test/home') } }), 100);
    setTimeout(() => ${how === 'close' ? "say({ method: 'Target.targetDestroyed', params: { targetId: 'main' } })" : 'process.exit(0)'}, 400);
  }
});
`,
    { mode: 0o700 },
  );
  return path;
}

for (const how of /** @type {const} */ (['close', 'quit']))
  test(`the window is done with: ${how}, and the login of the site comes back`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ezai-login-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const chrome = createLogin({ chrome: () => fakeChrome(dir, how), profile: join(dir, 'profile') });
    const first = chrome.start('https://site.test/login');
    // asked again while it is open: the same window
    assert.equal(chrome.start('https://site.test/login'), first);
    const got = await first;
    assert.equal(got.result, 'done');
    assert.ok(got.result === 'done');
    assert.equal(got.url, 'https://site.test/home');
    assert.deepEqual(
      got.cookies.map((c) => c.name),
      ['login'],
    );
  });
