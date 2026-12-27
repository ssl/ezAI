// DOM, i18n, theme and router helpers shared by all components.

import { safeDecode } from './paths.js';

/**
 * Strings become text nodes, never HTML.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {HAttrs<HTMLElementTagNameMap[K]> | null} [attrs]
 * @param {...HChild} children
 * @returns {HTMLElementTagNameMap[K]}
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), /** @type {EventListener} */ (v));
    else if (k === 'class') el.className = String(v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of /** @type {unknown[]} */ (children).flat(Infinity))
    if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

/**
 * A stroke icon from ICONS, drawn in currentColor.
 * @param {IconName | (string & {})} name an unknown name gives the dot
 * @returns {SVGSVGElement}
 */
export function icon(name) {
  const d = /** @type {Record<string, string>} */ (ICONS)[name] ?? ICONS.dot;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('ez-icon');
  svg.innerHTML = d;
  return svg;
}

export const ICONS = {
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M16 7l3 3"/>',
  download: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  dot: '<circle cx="12" cy="12" r="2"/>',
  columns: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 5v14"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m4 18 5-5 3 3 3.5-3.5L20 17"/>',
  terminal: '<path d="m5 8 4 4-4 4M12 17h7"/>',
  folder: '<path d="M4 6h5l2 2h9v10H4z"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3 3-5 6-5s6 2 6 5M16 5a3 3 0 0 1 0 6M21 20c0-2-1.5-4-4-4.6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  up: '<path d="M6 15l6-6 6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  book: '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z"/><path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19v-3M9 7h6M9 10.5h4"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  arrowUp: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1"/>',
  check: '<path d="m5 12 5 5L20 7"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>',
  flag: '<path d="M5 21V4"/><path d="M5 4h12l-2 4 2 4H5"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
  chevronRight: '<path d="m9 6 6 6-6 6"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  shield: '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/>',
  swap: '<path d="M7 7h11l-3-3M17 17H6l3 3"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  file: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
  play: '<path d="M7 5v14l11-7z"/>',
  pause: '<path d="M9 6v12M15 6v12"/>',
  code: '<path d="m8 8-4 4 4 4M16 8l4 4-4 4"/>',
  chat: '<path d="M5 5h14v10H9l-4 4z"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  globe: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.5 2.2 2.5 13.8 0 16M12 4c-2.5 2.2-2.5 13.8 0 16"/>',
  back: '<path d="M15 6l-6 6 6 6"/>',
  forward: '<path d="m9 6 6 6-6 6"/>',
  reload: '<path d="M19 12a7 7 0 1 1-2.1-5M19 5v4h-4"/>',
  bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  pauseCircle: '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
  minusCircle: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
  archive: '<path d="M4 8h16v11H4zM3 4h18v4H3zM10 12h4"/>',
  more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
  skill: '<path d="M12 3.5 14 10l6.5 2-6.5 2-2 6.5-2-6.5-6.5-2 6.5-2z"/>',
  prompt: '<path d="M5 5h14v10H9l-4 4z"/><path d="m13.5 7.5-3 5"/>',
  master:
    '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="4" r="1.6"/><circle cx="5" cy="18" r="1.6"/><circle cx="19" cy="18" r="1.6"/><path d="M12 5.6V9M6.3 17l3.2-2.9M17.7 17l-3.2-2.9"/>',
  alert: '<path d="M12 4 21 19H3z"/><path d="M12 10v4M12 16.6v.1"/>',
  moon: '<path d="M19 14.5A7.5 7.5 0 0 1 9.5 5 7.5 7.5 0 1 0 19 14.5z"/>',
};

// i18n
export const I18N_NAMESPACES = [
  'files',
  'models',
  'usage',
  'routines',
  'agents',
  'notify',
  'skills',
  'prompts',
  'mcp',
  'computer',
  'master',
  'images',
];
/** @typedef {Record<string, unknown>} I18nDict */
/** @type {I18nDict} */
let dict = {};
/** @type {I18nDict} */
let fallback = {};
/**
 * Loads `lang` with English as the fallback and sets <html lang>.
 * @param {string} lang
 */
export async function loadI18n(lang) {
  /** @type {(f: string) => Promise<I18nDict>} */
  const one = (f) =>
    fetch(`i18n/${f}.json`)
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}));
  // a namespace file i18n/<lang>.<ns>.json is merged under the key <ns>
  /** @param {string} l */
  const get = async (l) => {
    const [base, ...parts] = await Promise.all([one(l), ...I18N_NAMESPACES.map((ns) => one(`${l}.${ns}`))]);
    I18N_NAMESPACES.forEach((ns, i) => {
      const own = base[ns];
      const part = parts[i];
      if (part && Object.keys(part).length) base[ns] = { ...(own && typeof own === 'object' ? own : {}), ...part };
    });
    return base;
  };
  [dict, fallback] = await Promise.all([get(lang), get('en')]);
  document.documentElement.lang = lang;
}
/** The language of the page, for number and date formats that follow the chosen language rather than the browser. */
export const uiLang = () => document.documentElement.lang || 'en';
/**
 * @param {string} key
 * @param {Record<string, string | number | null | undefined>} [vars]
 * @returns {string}
 */
export function t(key, vars = {}) {
  /**
   * @param {I18nDict} d
   * @returns {unknown}
   */
  const pick = (d) =>
    key
      .split('.')
      .reduce((/** @type {unknown} */ o, k) => (o && typeof o === 'object' ? /** @type {Record<string, unknown>} */ (o)[k] : undefined), d);
  const s = pick(dict) ?? pick(fallback) ?? key;
  return String(s).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`));
}

// theme
/**
 * Theme tokens become --ez-<name> on :root.
 * @param {Theme} theme
 */
export function applyTheme(theme) {
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  root.dataset.mode = theme.mode;
  let style = document.getElementById('ez-theme-tokens');
  if (!style) {
    style = document.createElement('style');
    style.id = 'ez-theme-tokens';
    document.head.append(style);
  }
  const vars = Object.entries(theme.tokens ?? {})
    .filter(([k, v]) => /^[a-z0-9-]+$/.test(k) && !/[;{}<>]/.test(String(v)))
    .map(([k, v]) => `  --ez-${k}: ${v};`)
    .join('\n');
  // the id comes from a theme file, so it stays out of the selector
  style.textContent = `:root[data-theme] {\n${vars}\n}`;
  let extra = /** @type {HTMLLinkElement | null} */ (document.getElementById('ez-theme-css'));
  if (theme.css) {
    if (!extra) {
      extra = document.createElement('link');
      extra.id = 'ez-theme-css';
      extra.rel = 'stylesheet';
      document.head.append(extra);
    }
    extra.href = theme.css;
  } else extra?.remove();
}

// router
/** @typedef {(params: Record<string, string>, outlet: HTMLElement) => void | (() => void)} RouteView */
/** @type {{ re: RegExp, keys: string[], view: RouteView }[]} */
const routes = [];
/**
 * A view may return a cleanup function.
 * @param {string} pattern
 * @param {RouteView} view
 */
export function route(pattern, view) {
  /** @type {string[]} */
  const keys = [];
  const re = new RegExp(
    `^${pattern.replace(/:(\w+)/g, (_, k) => {
      keys.push(k);
      return '([^/]+)';
    })}$`,
  );
  routes.push({ re, keys, view });
}
/** @type {(() => void) | null} */
let cleanup = null;
/** @typedef {() => true | Promise<boolean>} LeaveGuard */
/**
 * A sheet guards on top of the view it opened over, so every guard stays until its own owner removes it.
 * @type {LeaveGuard[]}
 */
const leaveGuards = [];
/**
 * `may` answers true, or asks the user and resolves with the answer. A page reload or a shell redraw does not ask.
 * @param {LeaveGuard} may
 * @returns {() => void} removes the guard
 */
export function guardLeave(may) {
  leaveGuards.push(may);
  return () => dropGuards([may]);
}
/** @param {LeaveGuard[]} guards */
function dropGuards(guards) {
  for (const g of guards) {
    const i = leaveGuards.lastIndexOf(g);
    if (i >= 0) leaveGuards.splice(i, 1);
  }
}
/**
 * Asks each guard in turn and stops at the first no; true without a question when none of them asks.
 * @param {LeaveGuard[]} guards
 * @returns {true | Promise<boolean>}
 */
function askGuards(guards) {
  for (const [i, guard] of guards.entries()) {
    const may = guard();
    if (may === true) continue;
    const rest = guards.slice(i + 1);
    return rest.length ? may.then((yes) => yes && askGuards(rest)) : may;
  }
  return true;
}
/**
 * Renders the route of the current hash into `outlet` and follows hash changes.
 * @param {HTMLElement} outlet
 * @returns {() => void} stops the router and cleans up the view on screen
 */
export function startRouter(outlet) {
  let shown = location.hash;
  /** The place of the entry on screen in the history of this tab; every entry carries its own in its state. */
  let at = -1;
  /** @returns {number | null} null for an entry the router has not seen yet */
  const placeOf = () => (typeof history.state?.ezAt === 'number' ? history.state.ezAt : null);
  let asking = false;
  let undoing = false;
  const onHash = () => {
    if (undoing) {
      undoing = false;
      if (location.hash === shown) return;
    }
    // the newest guard first: a sheet asks before the view under it
    const guards = leaveGuards.toReversed();
    // while the question is open the address stays where it is
    const may = asking ? null : askGuards(guards);
    if (may === true) return go();
    // a new entry comes right after the one on screen; one reached with Back or Forward knows its place
    const steps = (placeOf() ?? at + 1) - at;
    // the address goes back to the view on screen by walking the history, so no entry is overwritten
    if (steps) {
      undoing = true;
      history.go(-steps);
    }
    if (!may) return;
    asking = true;
    may.then((yes) => {
      asking = false;
      if (!yes || !steps) return;
      dropGuards(guards);
      history.go(steps);
    });
  };
  const go = () => {
    shown = location.hash;
    at = placeOf() ?? at + 1;
    history.replaceState({ ...history.state, ezAt: at }, '');
    const path = location.hash.replace(/^#/, '').split('?')[0] || '/';
    cleanup?.();
    cleanup = null;
    outlet.replaceChildren();
    for (const r of routes) {
      const m = r.re.exec(path);
      if (m) {
        const params = Object.fromEntries(r.keys.map((k, i) => [k, safeDecode(m[i + 1] ?? '')]));
        cleanup = r.view(params, outlet) || null;
        break;
      }
    }
    window.dispatchEvent(new CustomEvent('ez:route', { detail: { path } }));
  };
  window.addEventListener('hashchange', onHash);
  go();
  return () => {
    window.removeEventListener('hashchange', onHash);
    cleanup?.();
    cleanup = null;
  };
}
/** @param {string} path */
export function navigate(path) {
  location.hash = `#${path}`;
}

/**
 * A small reactive store for state shared between components.
 * @template {object} T
 * @param {T} initial
 * @returns {StateStore<T>}
 */
export function createState(initial) {
  let state = initial;
  /** @type {Set<(state: T) => void>} */
  const subs = new Set();
  return {
    get: () => state,
    set(patch) {
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
      for (const s of subs) s(state);
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

/**
 * Account colours run 1..8 and wrap around.
 * @param {number | string} color
 */
export function profileColorVar(color) {
  return `var(--ez-profile-${((((Number(color) - 1) % 8) + 8) % 8) + 1})`;
}

/**
 * A ring showing the share of an account still free (0..1); null means not measured and draws a full ring.
 * @param {number | null | undefined} free
 * @param {string} tint a CSS colour
 */
export function dial(free, tint) {
  const el = h('i', { class: 'ez-dial', 'aria-hidden': 'true' });
  el.style.setProperty('--free', String(Math.round((free ?? 1) * 100)));
  el.style.setProperty('--tint', tint);
  return el;
}
