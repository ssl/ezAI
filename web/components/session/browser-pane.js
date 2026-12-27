// In the desktop app a native browser view covers the stage; in a browser tab the pane only explains that.
import { h, icon, t } from '../../core/ui.js';

/** The least width beside the stage, in px, that still holds a toast. */
const TOAST_ROOM = 280;
/** A bind that takes longer than this shows that it is still connecting. */
const SLOW_BIND_MS = 1_000;
/** After a failed bind the pane tries again by itself, waiting twice as long each time up to the last. */
const REBIND_MS = [5_000, 10_000, 20_000, 30_000];
let dialogIds = 0;

/** @returns {EzaiDesktopBrowser | null} null in a normal browser tab */
export const desktop = () => (typeof window !== 'undefined' && window.ezaiDesktop?.browser) || null;

/**
 * @typedef {object} BrowserPaneOptions
 * @property {Client} client
 * @property {string} sid
 * @property {() => void} onClose
 */
/**
 * Outside the desktop app `openUrl` is null and `wantTab` is absent.
 * @typedef {object} BrowserPane
 * @property {HTMLElement} el
 * @property {((url: string) => Promise<unknown>) | null} openUrl
 * @property {(tabId: string) => Promise<unknown>} [wantTab]
 * @property {() => void} dispose
 */

/**
 * @param {string} part
 * @param {IconName} ic
 * @param {string} label
 * @param {() => void} fn
 */
const btn = (part, ic, label, fn) =>
  h(
    'button',
    {
      type: 'button',
      class: 'ez-btn',
      'data-variant': 'ghost',
      'data-size': 'icon',
      'data-part': part,
      'aria-label': label,
      title: label,
      onclick: fn,
    },
    icon(ic),
  );

/**
 * @param {BrowserPaneOptions} options
 * @returns {BrowserPane}
 */
export function createBrowserPane({ client, sid, onClose }) {
  const d = desktop();
  const close = btn('browser-close', 'x', t('browser.hide'), () => onClose());

  if (!d) {
    const el = h(
      'aside',
      { 'data-part': 'browser-pane', 'data-mode': 'web', 'aria-label': t('browser.title') },
      h('div', { 'data-part': 'browser-toolbar' }, h('strong', { 'data-part': 'browser-heading' }, t('browser.title')), close),
      h(
        'div',
        { 'data-part': 'browser-web-note' },
        icon('globe'),
        h('p', {}, h('strong', {}, t('browser.webTitle'))),
        h('p', { class: 'ez-muted' }, t('browser.webBody')),
        h('code', {}, 'npm run desktop'),
      ),
    );
    return { el, openUrl: null, dispose() {} };
  }
  return desktopPane(d, client, sid, close);
}

/**
 * @param {EzaiDesktopBrowser} d
 * @param {Client} client
 * @param {string} sid
 * @param {HTMLButtonElement} close
 * @returns {BrowserPane}
 */
function desktopPane(d, client, sid, close) {
  const url = h('input', {
    class: 'ez-input',
    'data-part': 'browser-url',
    type: 'text',
    spellcheck: 'false',
    autocomplete: 'off',
    placeholder: t('browser.urlPlaceholder'),
    'aria-label': t('browser.url'),
  });
  const back = btn('browser-back', 'back', t('browser.back'), () => d.nav(sid, 'back'));
  const fwd = btn('browser-forward', 'forward', t('browser.forward'), () => d.nav(sid, 'forward'));
  const reload = btn('browser-reload', 'reload', t('browser.reload'), () => d.nav(sid, 'reload'));
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'browser-error' });
  const linkState = h('span', { 'data-part': 'browser-link-state' });
  const retry = h(
    'button',
    { type: 'button', class: 'ez-btn', 'data-part': 'browser-retry', onclick: () => rebindNow() },
    t('common.retry'),
  );
  const link = h('div', { 'data-part': 'browser-link', role: 'status', hidden: true }, linkState, retry);
  // a passkey does not work in this app: the page opens in Chrome, and the login comes back when that window is done with
  const loginBtn = btn('browser-login', 'key', t('browser.login'), () => void signIn());
  /** @param {string} part @param {string} label @param {boolean} ok */
  const endBtn = (part, label, ok) =>
    h('button', { type: 'button', class: 'ez-btn', 'data-part': part, onclick: () => d.endLogin?.(ok).catch(() => {}) }, label);
  const loginBar = h(
    'div',
    { 'data-part': 'browser-login-bar', role: 'status', hidden: true },
    h('span', {}, t('browser.loginOpen')),
    endBtn('browser-login-done', t('browser.loginDone'), true),
    endBtn('browser-login-cancel', t('common.cancel'), false),
  );
  const loginError = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'browser-login-error' });
  async function signIn() {
    loginError.textContent = '';
    loginBar.hidden = false;
    const result = await (d.login?.(sid) ?? Promise.resolve('failed')).catch(() => 'failed');
    loginBar.hidden = true;
    if (result === 'missing' || result === 'failed') loginError.textContent = t(`browser.loginErrors.${result}`);
  }
  const stage = h('div', { 'data-part': 'browser-stage', 'data-mode': 'native' });
  const strip = h('div', { 'data-part': 'browser-tabs', role: 'tablist', 'aria-label': t('browser.tabs') });
  const el = h(
    'aside',
    { 'data-part': 'browser-pane', 'data-mode': 'desktop', 'aria-label': t('browser.title') },
    strip,
    h(
      'div',
      { 'data-part': 'browser-toolbar' },
      back,
      fwd,
      reload,
      h(
        'form',
        {
          'data-part': 'browser-url-form',
          onsubmit: (e) => {
            e.preventDefault();
            if (url.value.trim()) d.nav(sid, 'go', url.value.trim());
            url.blur();
          },
        },
        url,
      ),
      d.login ? loginBtn : null,
      close,
    ),
    err,
    link,
    loginError,
    loginBar,
    stage,
  );

  // the native view would cover an open menu or dialog, so it hides while one is open
  let disposed = false,
    raf = 0;
  /** What the app was told last; null before the first time and when it has to hear it again. @type {string | null} */
  let told = null;
  const overlayOpen = () =>
    !!document.querySelector(
      '[data-part="session-menu"], [data-part="lightbox"], [data-resizing="true"], .ez-popover, dialog[open], [data-part="app"][data-drawer="open"]',
    );
  /**
   * Toasts would be drawn under the native view, so they move to the left of it; true when one is still under it.
   * @param {DOMRect} r the stage
   */
  const toastUnder = (r) => {
    const root = document.documentElement;
    // a stage that leaves no room beside it keeps the toasts where they are
    if (r.width >= 2 && r.left >= TOAST_ROOM)
      root.style.setProperty('--toast-shift', `${Math.max(0, Math.round(window.innerWidth - r.left))}px`);
    else root.style.removeProperty('--toast-shift');
    for (const toast of document.querySelectorAll('[data-part="toast"]')) {
      const b = toast.getBoundingClientRect();
      if (b.right > r.left && b.left < r.right && b.bottom > r.top && b.top < r.bottom) return true;
    }
    return false;
  };
  const place = () => {
    raf = 0;
    if (disposed) return;
    const r = stage.getBoundingClientRect();
    const hide = !stage.isConnected || r.width < 2 || toastUnder(r) || overlayOpen();
    const rect = hide ? null : { x: r.left, y: r.top, width: r.width, height: r.height };
    // every stream of text into the page ends up here; the app only has to hear about a change
    const now = JSON.stringify(rect);
    if (now === told) return;
    told = now;
    d.bounds(sid, rect);
  };
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(place);
  };
  /** A view made after the last report has not heard where it goes. */
  const scheduleAgain = () => {
    told = null;
    schedule();
  };
  const ro = new ResizeObserver(schedule);
  ro.observe(stage);
  // menus, dialogs and the lightbox are children of the body; the rest that hides the view is an attribute
  const watchers = [new MutationObserver(schedule), new MutationObserver(schedule), new MutationObserver(schedule)];
  watchers[0]?.observe(document.body, { childList: true });
  watchers[1]?.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open', 'data-drawer', 'data-resizing'] });
  const toasts = document.querySelector('[data-part="toasts"]');
  if (toasts) watchers[2]?.observe(toasts, { childList: true });
  window.addEventListener('resize', schedule);

  // the app owns the views; the daemon is told about each one so Claude can drive it
  /** @type {EzaiBrowserTabs['tabs']} */
  let tabs = [];
  /** @type {string | null} */
  let active = null;
  /** @type {string | null} */
  let shownTab = null;
  /** @type {Set<string>} ids of the tabs the daemon knows */
  const bound = new Set();
  /** @param {EzaiBrowserTabs['tabs'][number]} tb */
  const label = (tb) => {
    if (tb.title) return tb.title;
    try {
      return tb.url && tb.url !== 'about:blank' ? new URL(tb.url).host : t('browser.newTab');
    } catch {
      return t('browser.newTab');
    }
  };
  function paintTabs() {
    strip.replaceChildren(
      ...tabs.map((tb) =>
        h(
          'div',
          { 'data-part': 'browser-tab', 'data-active': String(tb.id === active), role: 'presentation' },
          h(
            'button',
            {
              type: 'button',
              role: 'tab',
              'aria-selected': String(tb.id === active),
              'data-part': 'browser-tab-select',
              title: label(tb),
              onclick: () => select(tb.id),
            },
            h('span', {}, label(tb)),
          ),
          tabs.length > 1
            ? h(
                'button',
                {
                  type: 'button',
                  'data-part': 'browser-tab-close',
                  'aria-label': t('browser.closeTab'),
                  title: t('browser.closeTab'),
                  onclick: () => d.closeTab(sid, tb.id),
                },
                icon('x'),
              )
            : null,
        ),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'ez-btn',
          'data-variant': 'ghost',
          'data-size': 'icon',
          'data-part': 'browser-tab-new',
          'aria-label': t('browser.newTab'),
          title: t('browser.newTab'),
          onclick: async () => {
            await d.newTab(sid);
            url.focus();
          },
        },
        icon('plus'),
      ),
    );
  }
  /** @param {string} id */
  async function select(id) {
    await d.activate(sid, id);
    client.request('browser.activate', { id: sid, tabId: id }).catch(() => {});
  }
  /** @param {unknown} e */
  const bindError = (e) => t('browser.bindError', { msg: e instanceof Error ? e.message : String(e) });
  /** Tabs whose last bind failed; '' when attaching to the app failed before there were tabs. @type {Set<string>} */
  const failed = new Set();
  let binding = 0,
    slow = false,
    rebindStep = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let slowTimer;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let rebindTimer;
  function paintLink() {
    const connecting = binding > 0 && (slow || failed.size > 0);
    linkState.textContent = connecting ? t('conn.connecting') : '';
    retry.hidden = connecting || !failed.size;
    link.hidden = !connecting && !failed.size;
    err.hidden = connecting; // the last failure is old news while the next try runs
    if (!failed.size) err.textContent = '';
  }
  /** @param {string} id @param {unknown} e */
  function fail(id, e) {
    failed.add(id);
    err.textContent = bindError(e);
    if (!rebindTimer && !disposed) {
      const ms = REBIND_MS[Math.min(rebindStep++, REBIND_MS.length - 1)];
      rebindTimer = setTimeout(rebindNow, ms);
    }
  }
  function succeeded(/** @type {string} */ id) {
    failed.delete(id);
    if (failed.size) return;
    rebindStep = 0;
    clearTimeout(rebindTimer);
    rebindTimer = undefined;
  }
  /** @param {() => Promise<void>} fn */
  async function connecting(fn) {
    if (!binding++)
      slowTimer = setTimeout(() => {
        slow = true;
        paintLink();
      }, SLOW_BIND_MS);
    paintLink();
    try {
      await fn();
    } finally {
      if (!--binding) {
        clearTimeout(slowTimer);
        slow = false;
      }
      paintLink();
    }
  }
  function rebindNow() {
    clearTimeout(rebindTimer);
    rebindTimer = undefined;
    if (disposed) return;
    if (failed.has('')) return void start();
    for (const id of [...failed]) bindTab(id);
  }
  /** Tabs with a bind on its way, and those of them that changed meanwhile and are worth another try. */
  const inFlight = new Set();
  const again = new Set();
  /** @param {string} id */
  async function bindTab(id) {
    if (inFlight.has(id)) return void again.add(id);
    if (bound.has(id)) return;
    bound.add(id);
    inFlight.add(id);
    let retry = false;
    await connecting(async () => {
      try {
        const a = await d.attach(sid, id);
        await client.request('browser.bind', { id: sid, tabId: id, targetId: a.targetId, cdpPort: a.cdpPort });
        // restored tabs are bound side by side: the daemon's first one is not necessarily the active one
        if (id === active) client.request('browser.activate', { id: sid, tabId: id }).catch(() => {});
        succeeded(id);
      } catch (e) {
        bound.delete(id);
        // a view held in a dialog is not found until it is answered, which changes the tab while this bind still waits
        if (/** @type {RequestError | null} */ (e)?.code === 'not_found') {
          retry = again.has(id) && tabs.some((x) => x.id === id);
          succeeded(id);
        } else if (tabs.some((x) => x.id === id)) fail(id, e);
        else succeeded(id); // closed while it was being bound
      }
    });
    inFlight.delete(id);
    again.delete(id);
    if (retry && !disposed) return bindTab(id);
    scheduleAgain();
  }
  /** Id of the page dialog on the stage, 0 for none. */
  let dialogShown = 0;
  /** The app hides the view while its page waits on an alert or confirm, which takes the view's place on the stage. */
  function paintDialog() {
    const tb = tabs.find((x) => x.id === active);
    const dlg = tb?.dialog ?? null;
    if ((dlg?.id ?? 0) === dialogShown) return;
    dialogShown = dlg?.id ?? 0;
    if (!tb || !dlg) {
      stage.replaceChildren();
      return;
    }
    /** @param {boolean} ok */
    const answer = (ok) => d.answerDialog?.(sid, tb.id, dlg.id, ok).catch(() => {});
    let from = dlg.origin;
    try {
      from = new URL(dlg.origin).host || dlg.origin;
    } catch {}
    const msgId = `ez-browser-dialog-${++dialogIds}`;
    const ok = h(
      'button',
      { type: 'button', class: 'ez-btn', 'data-variant': 'primary', 'data-part': 'browser-dialog-ok', onclick: () => answer(true) },
      t('browser.dialogOk'),
    );
    stage.replaceChildren(
      h(
        'div',
        {
          'data-part': 'browser-dialog',
          'data-type': dlg.type,
          role: 'alertdialog',
          'aria-label': from || t('browser.title'),
          'aria-describedby': msgId,
          onkeydown: (/** @type {KeyboardEvent} */ e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            answer(dlg.type === 'alert');
          },
        },
        from ? h('strong', { 'data-part': 'browser-dialog-origin' }, from) : null,
        h('p', { id: msgId, 'data-part': 'browser-dialog-message' }, dlg.message),
        h(
          'div',
          { 'data-part': 'browser-dialog-actions' },
          dlg.type === 'confirm'
            ? h(
                'button',
                { type: 'button', class: 'ez-btn', 'data-part': 'browser-dialog-cancel', onclick: () => answer(false) },
                t('common.cancel'),
              )
            : null,
          ok,
        ),
      ),
    );
    // an alertdialog takes focus, so Escape and Enter reach it without a Tab first
    ok.focus();
  }
  /** @param {EzaiBrowserTabs} info */
  function setTabs(info) {
    const was = active;
    tabs = info.tabs;
    active = info.active;
    paintTabs();
    paintDialog();
    for (const tb of tabs) bindTab(tb.id);
    for (const id of [...bound]) if (!tabs.some((x) => x.id === id)) bound.delete(id);
    for (const id of [...failed]) if (id && !tabs.some((x) => x.id === id)) succeeded(id);
    paintLink();
    if (active && active !== was && bound.has(active)) client.request('browser.activate', { id: sid, tabId: active }).catch(() => {});
  }
  const offTabs = d.onTabs((info) => {
    if (info.sid === sid) setTabs(info);
  });
  const offState = d.onState((s) => {
    if (s.sid !== sid) return;
    const switched = !!shownTab && s.tabId !== shownTab;
    shownTab = s.tabId;
    if (switched || document.activeElement !== url) url.value = s.url && s.url !== 'about:blank' ? s.url : ''; // a tab switch always replaces the address, even while typing
    back.disabled = !s.canGoBack;
    fwd.disabled = !s.canGoForward;
    loginBtn.disabled = !/^https?:/.test(s.url);
    el.dataset.loading = s.loading ? 'true' : 'false';
  });

  async function start() {
    await connecting(async () => {
      try {
        const info = await d.attach(sid);
        succeeded('');
        setTabs(info);
      } catch (e) {
        fail('', e);
      }
    });
    scheduleAgain();
  }
  const offRe = client.on('reconnected', () => {
    bound.clear();
    if (failed.has('')) return void start();
    d.tabs(sid)
      .then(setTabs)
      .catch(() => {});
  });
  start();

  return {
    el,
    openUrl: (u) => d.newTab(sid, u),
    wantTab: (tabId) => d.newTab(sid, '', tabId),
    dispose() {
      disposed = true;
      clearTimeout(rebindTimer);
      clearTimeout(slowTimer);
      ro.disconnect();
      for (const w of watchers) w.disconnect();
      document.documentElement.style.removeProperty('--toast-shift');
      window.removeEventListener('resize', schedule);
      offState();
      offRe();
      offTabs();
      d.bounds(sid, null); // the views stay alive, hidden, so Claude keeps its tabs and logins
    },
  };
}
