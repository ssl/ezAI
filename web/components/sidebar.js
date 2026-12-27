import { headroom, metered, usable, watchLimits } from '../core/accounts-data.js';
import { masterHub } from '../core/master.js';
import { NAV } from '../core/nav.js';
import { safeDecode } from '../core/paths.js';
import { keepFocus } from '../core/refocus.js';
import { sessionCache } from '../core/session-cache.js';
import { dial, h, icon, navigate, profileColorVar, t } from '../core/ui.js';
import { openPalette } from './palette.js';
import { openUpdatePanel } from './update-panel.js';

const currentPath = () => location.hash.replace(/^#/, '').split('?')[0] || '/';
const mac = /Mac/.test(navigator.platform);

/**
 * 'today' | 'yesterday' | 'earlier' for an ISO time.
 * @param {string} iso
 * @param {Date} [now]
 */
function dayBucket(iso, now = new Date()) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const at = Date.parse(iso);
  return at >= midnight ? 'today' : at >= midnight - 86_400_000 ? 'yesterday' : 'earlier';
}

/** ISO times sort as plain text; localeCompare is many times slower. @param {Session} a @param {Session} b */
const newestFirst = (a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);

/**
 * What a session is doing, as one small mark: a spinner (busy), a pause (waits for the user), a bar (limit).
 * @type {Partial<Record<SessionStatus, IconName | null>>}
 */
const STATE_MARK = { running: null, waiting_approval: 'pauseCircle', limit_reached: 'minusCircle' };

/**
 * `el` is the rail, `top` the bar above the view; on a phone the rail is a drawer and holds the new-session button.
 * @param {HTMLElement} el
 * @param {ViewContext} ctx
 * @param {HTMLElement} top
 * @param {HTMLElement} conn the connection status, shown at the end of the bar
 * @param {HTMLElement} account the slot for the account chip of the open view
 * @returns {() => void} removes every listener, before the shell is drawn again
 */
export function mountSidebar(el, ctx, top, conn, account) {
  const list = h('div', { 'data-part': 'session-list', role: 'navigation', 'aria-label': t('sidebar.sessions') });
  const nav = h('nav', { 'data-part': 'nav', 'aria-label': t('sidebar.navLabel') });
  const brand = h('a', { class: 'ez-brand', href: '#/', 'data-part': 'brand', 'aria-label': 'ezAI' }, 'ez', h('b', {}, 'AI'));
  const create = h(
    'button',
    {
      class: 'ez-btn',
      type: 'button',
      'data-part': 'new-session',
      'aria-label': t('nav.new'),
      title: t('nav.new'),
      onclick: () => navigate('/new'),
    },
    icon('plus'),
    h('span', { 'data-part': 'new-session-label' }, t('nav.new')),
  );
  const tabs = h('div', { class: 'ez-glass', 'data-part': 'tabs' }, list);
  // the master's microphone stays on while you move through the app: every screen says so
  const hub = masterHub(ctx.client);
  const listening = h('a', { href: '#/master', 'data-part': 'master-on', hidden: true }, icon('mic'), t('master.live'));
  const showListening = () => {
    // the Master screen shows its microphone itself
    listening.hidden = hub.mic() === 'off' || currentPath() === '/master';
  };
  const offHub = hub.subscribe((what) => what === 'mic' && showListening());
  showListening();
  const end = h(
    'div',
    { class: 'ez-glass', 'data-part': 'topbar-end' },
    listening,
    conn,
    account,
    h(
      'button',
      {
        class: 'ez-btn',
        'data-variant': 'ghost',
        type: 'button',
        'data-part': 'palette-open',
        'aria-label': t('palette.title'),
        title: t('palette.title'),
        onclick: () => openPalette(ctx),
      },
      icon('search'),
      h('kbd', {}, mac ? '⌘K' : 'Ctrl K'),
    ),
  );

  /**
   * @param {Session} s
   * @param {Profile[]} profiles
   * @param {string | null} activeId
   */
  function sessionItem(s, profiles, activeId) {
    const p = profiles.find((x) => x.id === s.profileId);
    const active = s.id === activeId;
    const mark = STATE_MARK[s.status];
    // between turns its workers may still be busy
    const workers = s.status === 'idle' ? (s.workers ?? 0) : 0;
    const label =
      s.status in STATE_MARK
        ? t(`sidebar.status.${s.status}`)
        : workers
          ? workers === 1
            ? t('sidebar.worker')
            : t('sidebar.workers', { n: workers })
          : null;
    const status = label
      ? h(
          'span',
          { 'data-part': 'session-status', 'data-status': workers ? 'workers' : s.status, title: label, role: 'img', 'aria-label': label },
          mark ? icon(mark) : h('span', { class: 'ez-spin' }),
        )
      : null;
    return h(
      'a',
      {
        href: `#/s/${encodeURIComponent(s.id)}`,
        'data-part': 'session-item',
        'data-session': s.id,
        'data-status': s.status,
        'data-active': active ? 'true' : null,
        'aria-current': active ? 'page' : null,
        title: p ? `${s.title} (${p.label})` : s.title,
      },
      h(
        'span',
        { 'data-part': 'profile-dot' },
        dial(p && usable(p) && metered(p) ? headroom(limits.limits.get(p.id)) : null, profileColorVar(p?.color ?? 4)),
      ),
      h('span', { 'data-part': 'session-title' }, s.title || t('sidebar.untitled')),
      status,
    );
  }

  const limits = watchLimits(ctx.client, () => {
    if (el.isConnected) renderList();
  });
  let showArchive = false;
  // every change to any session redraws the list, so the focus is found again in the new one
  const renderList = () => keepFocus(list, 'data-session', drawList);
  /** What the list shows now: every event of every session comes by, and most change nothing here. */
  let shownList = '';
  /** The rows by session, used again while nothing in them changed. @type {Map<string, { key: string, el: HTMLElement }>} */
  let rows = new Map();
  function drawList() {
    const { sessions, profiles } = ctx.state.get();
    const activeSid = /^\/s\/([^/]+)/.exec(currentPath())?.[1];
    const activeId = activeSid ? safeDecode(activeSid) : null;
    const items = sessions.filter((s) => !s.archived && !s.hidden).sort(newestFirst);
    const archived = sessions.filter((s) => s.archived && !s.hidden).sort(newestFirst);
    /** @type {(s: Session) => string} */
    const keyOf = (s) => {
      const p = profiles.find((x) => x.id === s.profileId);
      const free = p && usable(p) && metered(p) ? headroom(limits.limits.get(p.id)) : null;
      return JSON.stringify([s.id, s.title, s.status, s.workers, s.id === activeId, p?.label, p?.color, free]);
    };
    const keys = new Map([...items, ...(showArchive ? archived : [])].map((s) => [s.id, keyOf(s)]));
    const now = new Date();
    const buckets = new Map(items.map((s) => [s.id, dayBucket(s.updatedAt, now)]));
    const next = `${items.map((s) => `${buckets.get(s.id)}${keys.get(s.id)}`).join()}|${showArchive}${archived.length}${showArchive ? archived.map((s) => keys.get(s.id)).join() : ''}`;
    if (next === shownList) return;
    shownList = next;
    const before = rows;
    rows = new Map();
    /** @type {(s: Session) => HTMLElement} */
    const rowOf = (s) => {
      const key = keys.get(s.id) ?? '';
      const had = before.get(s.id);
      const el = had?.key === key ? had.el : sessionItem(s, profiles, activeId);
      rows.set(s.id, { key, el });
      return el;
    };
    if (!items.length && !archived.length) {
      list.replaceChildren(h('p', { class: 'ez-faint', 'data-part': 'sidebar-empty' }, t('sidebar.empty')));
      return;
    }
    const groups = ['today', 'yesterday', 'earlier']
      .map((bucket) => {
        const group = items.filter((s) => buckets.get(s.id) === bucket);
        return group.length
          ? h(
              'section',
              { 'data-part': 'node-group' },
              h('h2', { 'data-part': 'node-heading' }, t(`sidebar.${bucket}`)),
              h('div', { 'data-part': 'node-sessions' }, group.map(rowOf)),
            )
          : null;
      })
      .filter((g) => g !== null);
    list.replaceChildren(
      ...groups,
      ...(archived.length
        ? [
            h(
              'section',
              { 'data-part': 'node-group', 'data-archive': 'true' },
              h(
                'button',
                {
                  type: 'button',
                  'data-part': 'archive-toggle',
                  'aria-expanded': String(showArchive),
                  title: t('sidebar.archive'),
                  onclick: () => {
                    showArchive = !showArchive;
                    renderList();
                  },
                },
                icon('archive'),
                h('span', { class: 'ez-sr' }, t('sidebar.archive')),
                h('span', { 'data-part': 'archive-count' }, String(archived.length)),
              ),
              showArchive ? h('div', { 'data-part': 'node-sessions' }, archived.map(rowOf)) : null,
            ),
          ]
        : []),
    );
  }

  // the update button is made once: its panel hangs on it, and drawing the menu again must not take it away
  const updateBadge = h('span', { 'data-part': 'nav-update-badge', hidden: true });
  /** @type {(() => void) | null} */
  let closeUpdate = null;
  const update = h(
    'button',
    {
      type: 'button',
      'data-part': 'nav-update',
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      onclick: () => {
        if (update.getAttribute('aria-expanded') === 'true') closeUpdate?.();
        else closeUpdate = openUpdatePanel(update, ctx.client, (status) => ctx.state.set({ update: status }));
      },
    },
    icon('download'),
    h('span', { 'data-part': 'nav-label' }, t('nav.update')),
    updateBadge,
  );
  function renderUpdate() {
    const behind = ctx.state.get().update?.behind ?? 0;
    updateBadge.hidden = behind === 0;
    updateBadge.textContent = behind ? String(behind) : '';
    update.setAttribute('aria-label', behind ? t('update.badge', { count: behind }) : t('nav.update'));
  }

  function renderNav() {
    const path = currentPath();
    nav.replaceChildren(
      ...NAV.flatMap((group, gi) => [
        gi ? h('hr', { 'data-part': 'nav-sep', 'aria-hidden': 'true', 'data-end': gi === NAV.length - 1 ? 'true' : null }) : null,
        // the last group is settings: the update button sits right above it
        gi === NAV.length - 1 ? update : null,
        ...group.map(([key, href, ic]) => {
          const active = path === href;
          return h(
            'a',
            { href: `#${href}`, 'data-part': 'nav-link', 'data-active': active ? 'true' : null, 'aria-current': active ? 'page' : null },
            icon(ic),
            h('span', { 'data-part': 'nav-label' }, t(`nav.${key}`)),
          );
        }),
      ]).filter((n) => n !== null),
    );
  }

  // desktop app without a title bar: the brand gives way to close and full screen while the pointer is on it
  const own = window.ezaiDesktop?.window;
  /**
   * @param {string} part
   * @param {string} key
   * @param {() => void} fn
   */
  const winBtn = (part, key, fn) => h('button', { type: 'button', 'data-part': part, 'aria-label': t(key), title: t(key), onclick: fn });
  const head = own
    ? h(
        'div',
        { 'data-part': 'brand-cell' },
        brand,
        h(
          'div',
          { 'data-part': 'frame-buttons' },
          winBtn('window-close', 'window.close', own.close),
          winBtn('window-zoom', 'window.fullscreen', own.fullscreen),
        ),
      )
    : brand;
  if (own) document.documentElement.dataset.chrome = 'own';
  el.replaceChildren(head, nav);
  top.append(tabs, end);
  // the new-session button closes the tab capsule; on a phone it is the first row of the drawer
  const narrow = matchMedia('(max-width: 767px)');
  const place = () => {
    if (narrow.matches) head.after(create);
    else tabs.append(create);
  };
  narrow.addEventListener('change', place);
  place();
  // a mouse wheel moves the tab strip sideways
  tabs.addEventListener(
    'wheel',
    (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || list.scrollWidth <= list.clientWidth) return;
      e.preventDefault();
      moved = true;
      list.scrollLeft += e.deltaY;
    },
    { passive: false },
  );
  // the text is fetched while the pointer is still on its way to the click
  for (const ev of ['pointerover', 'pointerdown', 'focusin'])
    list.addEventListener(
      ev,
      (e) => {
        const id = e.target instanceof Element ? e.target.closest('[data-session]')?.getAttribute('data-session') : null;
        if (id) sessionCache(ctx.client).prefetch(id);
      },
      { passive: true },
    );
  // tabs that run off the strip fade out at that edge instead of being cut mid-letter
  const fade = () => {
    const max = list.scrollWidth - list.clientWidth;
    list.dataset.fade = max <= 1 ? '' : `${list.scrollLeft > 1 ? 's' : ''}${list.scrollLeft < max - 1 ? 'e' : ''}`;
  };
  list.addEventListener('scroll', fade, { passive: true });
  // keep the open session whole inside the strip, clear of the faded edges; a route swaps the account chip within
  // one frame, which no resize observer sees, hence the second look a frame later
  const reveal = () => {
    const a = list.querySelector('[data-part="session-item"][data-active="true"]');
    if (a) {
      const lr = list.getBoundingClientRect(),
        ar = a.getBoundingClientRect(),
        max = list.scrollWidth - list.clientWidth;
      /** @param {'s' | 'e'} side */
      const edge = (side) =>
        (side === 's' ? list.scrollLeft + (ar.left - lr.left) <= 1 : list.scrollLeft + (ar.right - lr.left) >= list.scrollWidth - 1)
          ? 0
          : 32;
      if (ar.left < lr.left + edge('s')) list.scrollLeft = Math.max(0, list.scrollLeft + ar.left - lr.left - edge('s'));
      else if (ar.right > lr.right - edge('e')) list.scrollLeft = Math.min(max, list.scrollLeft + ar.right - lr.right + edge('e'));
    }
    fade();
  };
  const resized = new ResizeObserver(reveal);
  resized.observe(list);
  // a render follows the open session too, until the user moves the strip
  let moved = false;
  for (const ev of ['wheel', 'touchmove', 'pointerdown'])
    list.addEventListener(
      ev,
      () => {
        moved = true;
      },
      { passive: true },
    );
  const changed = new MutationObserver(() => (moved ? fade() : reveal()));
  changed.observe(list, { childList: true, subtree: true });
  renderList();
  renderNav();
  renderUpdate();
  reveal();
  const unsubscribe = ctx.state.subscribe(() => {
    renderList();
    renderUpdate();
  });
  const onRoute = () => {
    moved = false;
    renderList();
    renderNav();
    showListening();
    reveal();
    requestAnimationFrame(reveal);
  };
  window.addEventListener('ez:route', onRoute);
  return () => {
    window.removeEventListener('ez:route', onRoute);
    narrow.removeEventListener('change', place);
    unsubscribe();
    offHub();
    closeUpdate?.();
    limits.dispose();
    resized.disconnect();
    changed.disconnect();
  };
}
