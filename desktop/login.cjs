// Signing in with a passkey. macOS lets only browsers Apple approved use one for any site, and this app is not one of them.
// So the page opens in the installed Chrome, on a profile of ezAI's own, and the cookies of the site come back from there.
// Kept free of Electron so node --test can check it.
const { spawn } = require('node:child_process');
const { existsSync, mkdirSync, symlinkSync } = require('node:fs');
const { join } = require('node:path');
const { cookieToSet } = require('./restore.cjs');

/** @typedef {{ name: string, value: string, domain: string, path: string, expires: number, secure: boolean, httpOnly: boolean, sameSite?: string, partitionKey?: unknown }} CdpCookie */
/** @typedef {import('./restore.cjs').CookieSet & { expirationDate?: number }} LoginCookie */
/** `url` is the page the window showed last. @typedef {{ result: 'done', url: string, cookies: LoginCookie[] } | { result: 'cancelled' | 'missing' | 'failed' }} LoginResult */

const ANSWER_MS = 10_000;
const CLOSE_MS = 3000;
const LOOK_MS = 2000;
/** @type {Record<string, 'strict' | 'lax' | 'no_restriction'>} */
const SAME_SITE = { Strict: 'strict', Lax: 'lax', None: 'no_restriction' };

/** @param {string} platform @param {string} home */
function chromePath(platform, home) {
  const places =
    platform === 'darwin'
      ? ['/Applications', join(home, 'Applications')].map((dir) => join(dir, 'Google Chrome.app/Contents/MacOS/Google Chrome'))
      : platform === 'linux'
        ? ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome']
        : [];
  return places.find((p) => existsSync(p)) ?? null;
}

/** @param {string} url */
function webHost(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.hostname : '';
  } catch {
    return '';
  }
}

/**
 * The cookies of the sites the hosts belong to. How far a site reaches follows from its own cookies: Chrome refuses one for
 * all of `co.uk` or `github.io`, so the widest domain a host has a cookie for is still the same site.
 * @param {CdpCookie[]} cookies
 * @param {string[]} hosts
 * @returns {LoginCookie[]}
 */
function cookiesOf(cookies, hosts) {
  const wide = new Set(cookies.filter((c) => c.domain.startsWith('.')).map((c) => c.domain.slice(1)));
  const sites = hosts.filter(Boolean).map((host) => {
    const labels = host.split('.');
    return labels.map((_, i) => labels.slice(i).join('.')).findLast((d) => wide.has(d)) ?? host;
  });
  /** @type {LoginCookie[]} */
  const out = [];
  for (const c of cookies) {
    const domain = c.domain.replace(/^\./, '');
    // a cookie of a frame inside another site means nothing on its own
    if (c.partitionKey || !sites.some((s) => domain === s || domain.endsWith(`.${s}`))) continue;
    const set = cookieToSet({ ...c, hostOnly: !c.domain.startsWith('.'), sameSite: SAME_SITE[c.sameSite ?? ''] ?? 'unspecified' });
    if (set) out.push(c.expires > 0 ? { ...set, expirationDate: c.expires } : set);
  }
  return out;
}

/**
 * @param {{ chrome: () => string | null, profile: string, hosts?: string, args?: string[] }} o `profile` is the folder of ezAI's own
 *   Chrome profile, `hosts` the folder where Chrome finds the apps its extensions talk to (1Password's extension unlocks with its app)
 */
function createLogin({ chrome, profile, hosts, args = [] }) {
  /** @type {{ end(ok: boolean): void, show(): void, promise: Promise<LoginResult> } | null} */
  let open = null;

  /** @param {string} url @returns {Promise<LoginResult>} */
  function run(url) {
    const binary = chrome();
    if (!binary) return Promise.resolve({ result: 'missing' });
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    if (hosts && existsSync(hosts) && !existsSync(join(profile, 'NativeMessagingHosts'))) {
      try {
        symlinkSync(hosts, join(profile, 'NativeMessagingHosts'));
      } catch {}
    }
    /** @type {(r: LoginResult) => void} */
    let settle = () => {};
    /** @type {Promise<LoginResult>} */
    const promise = new Promise((resolve) => {
      settle = resolve;
    });
    // over a pipe only this process can reach it; a debugging port would be open to every program on the computer
    const child = spawn(
      binary,
      [
        `--user-data-dir=${profile}`,
        '--remote-debugging-pipe',
        '--no-first-run',
        '--no-default-browser-check',
        '--hide-crash-restore-bubble',
        ...args,
        'about:blank',
      ],
      {
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      },
    );
    const [, , , to, from] = /** @type {[null, null, null, import('node:stream').Writable, import('node:stream').Readable]} */ (
      /** @type {unknown} */ (child.stdio)
    );

    let seq = 0;
    let ended = false;
    let dead = false;
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>} */
    const waiting = new Map();
    /** @param {string} method @param {object} [params] @param {string} [sessionId] @returns {Promise<any>} */
    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        if (dead) throw new Error('Chrome is gone');
        const id = ++seq;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`${method}: no answer`));
        }, ANSWER_MS);
        waiting.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        to.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
      });

    /** The pages that are open. @type {Set<string>} */
    const pages = new Set();
    let main = '';
    let last = url;
    let ready = false;
    /** As last seen, for a Chrome that is quit instead of closed. @type {CdpCookie[]} */
    let cookies = [];
    const look = async () => {
      cookies = (await send('Storage.getCookies')).cookies;
    };

    const looking = setInterval(() => {
      if (ready) look().catch(() => {});
    }, LOOK_MS);

    /** @param {LoginResult['result']} result */
    const end = async (result) => {
      if (ended) return;
      ended = true;
      clearInterval(looking);
      if (result === 'done') await look().catch(() => {});
      // what was signed in to here is in the app now, or nowhere
      await send('Storage.clearCookies').catch(() => {});
      send('Browser.close').catch(() => {});
      if (!dead) {
        const kill = setTimeout(() => child.kill('SIGKILL'), CLOSE_MS);
        child.once('exit', () => clearTimeout(kill));
      }
      settle(result === 'done' ? { result, url: last, cookies: cookiesOf(cookies, [webHost(url), webHost(last)]) } : { result });
    };

    /** @param {string} method @param {any} params */
    const event = (method, params) => {
      const info = params.targetInfo;
      if (method === 'Target.targetCreated' && info.type === 'page') pages.add(info.targetId);
      if (method === 'Target.targetInfoChanged' && info.targetId === main && webHost(info.url)) {
        last = info.url;
        if (ready && !ended) look().catch(() => {});
      }
      if (method === 'Target.targetDestroyed' && pages.delete(params.targetId) && !pages.size && ready) end('done');
    };
    let rest = '';
    from.setEncoding('utf8');
    from.on('data', (/** @type {string} */ text) => {
      const frames = (rest + text).split('\0');
      rest = frames.pop() ?? '';
      for (const frame of frames) {
        const m = JSON.parse(frame);
        const w = waiting.get(m.id);
        if (!w) {
          if (m.method) event(m.method, m.params);
          continue;
        }
        waiting.delete(m.id);
        if (m.error) w.reject(new Error(m.error.message));
        else w.resolve(m.result);
      }
    });
    const gone = () => {
      dead = true;
      for (const w of waiting.values()) w.reject(new Error('Chrome is gone'));
      waiting.clear();
      end(ready ? 'done' : 'failed');
    };
    to.on('error', () => {});
    from.on('error', () => {});
    child.once('error', gone);
    child.once('exit', gone);

    (async () => {
      await send('Target.setDiscoverTargets', { discover: true });
      const { targetInfos } = await send('Target.getTargets');
      main =
        targetInfos.find((/** @type {{ type: string }} */ i) => i.type === 'page')?.targetId ??
        (await send('Target.createTarget', { url: 'about:blank' })).targetId;
      pages.add(main);
      // left by a Chrome that was quit before it could be cleared
      await send('Storage.clearCookies');
      const { sessionId } = await send('Target.attachToTarget', { targetId: main, flatten: true });
      await send('Page.navigate', { url }, sessionId);
      await send('Target.detachFromTarget', { sessionId });
      ready = true;
    })().catch(() => end('failed'));

    open = {
      end: (ok) => void end(ok ? 'done' : 'cancelled'),
      show: () => void send('Target.activateTarget', { targetId: main }).catch(() => {}),
      promise,
    };
    promise.finally(() => {
      open = null;
    });
    return promise;
  }

  return {
    /** One window at a time: asked again, the one that is open comes forward. @param {string} url @returns {Promise<LoginResult>} */
    start(url) {
      if (!webHost(url)) return Promise.resolve({ result: 'failed' });
      if (!open) return run(url);
      open.show();
      return open.promise;
    },
    /** @param {boolean} ok whether the login is to be used */
    end: (ok) => open?.end(ok),
  };
}

module.exports = { chromePath, cookiesOf, createLogin };
