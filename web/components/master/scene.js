// Master as a scene instead of lanes: what every scene shares. A scene draws its world and says where each session stands;
// the plate with the name, the state, the tool and the buttons is the same everywhere and is laid over it here.
import { keepFocus } from '../../core/refocus.js';
import { h, t } from '../../core/ui.js';
import { doing, laneOrder, laneState, mark, stateText, toolName } from './lane-state.js';

/** @type {MasterView[]} */
export const VIEWS = ['lanes', 'metro', 'office', 'base', 'mountain', 'space', 'garden', 'radar'];

/** The size of a plate on the scene, and of one with buttons. */
export const PLATE = { w: 212, h: 48, ask: 92 };
const MAX_ACTORS = 24;
/** The others at rest are only counted: they would make everybody who works smaller. */
const MAX_IDLE = 6;
const COLORS = [5, 2, 7, 8, 6, 3, 1];
const MOVE_MS = 700;
/** A large screen shows the same scene larger, not smaller with emptiness around it. */
const ZOOMS = [1.75, 1.6, 1.45, 1.3, 1.15];
const ZOOM_FROM = 900;

/** @typedef {import('./lane-state.js').LaneState} LaneState */
/**
 * A session as a scene draws it. `share` is how far it is, 0 to 1; without a task list `total` is 0 and `share` a guess by its state.
 * @typedef {{ id: string, state: LaneState, color: number, done: number, total: number, share: number, workers: Array<'run' | 'done' | 'failed'> }} Actor
 */
/** Where a plate goes: `x` is its middle, or the edge that `align` names. @typedef {{ x: number, y: number, align?: 'start' | 'end' }} Spot */
/** `need` is the height it cannot do without; `loose` plates are moved apart when they overlap. @typedef {{ height: number, need: number, svg: string, spots: Spot[], loose?: boolean }} Drawing */
/** @typedef {{ draw: (actors: Actor[], w: number, h: number) => Drawing }} Scene */

/** @type {Record<Exclude<MasterView, 'lanes'>, () => Promise<Scene>>} */
const SCENES = {
  metro: () => import('./metro.js'),
  office: () => import('./office.js'),
  base: () => import('./base.js'),
  mountain: () => import('./mountain.js'),
  space: () => import('./space.js'),
  garden: () => import('./garden.js'),
  radar: () => import('./radar.js'),
};

/** `done` of `total` steps, on at most `max` marks. @param {Actor} a @param {number} max @returns {[number, number]} */
export const marks = (a, max) => (a.total <= max ? [a.done, a.total] : [Math.round(a.share * max), max]);
/** A colour of the theme with another mixed in. @param {string} color @param {number} percent @param {string} [other] */
export const mix = (color, percent, other = 'black') => `color-mix(in oklab, ${color} ${percent}%, ${other})`;
/** @param {number} n */
export const hue = (n) => `var(--ez-profile-${n})`;
export const plateHeight = (/** @type {Actor} */ a) => (a.state === 'wait' ? PLATE.ask : PLATE.h);
/** The same made-up numbers every time, so a scene does not change when it is drawn again. @param {number} seed */
export const chance = (seed) => () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};
/** A number that belongs to an id, so a session always looks the same. @param {string} id */
export function seedOf(id) {
  let n = 2166136261;
  for (const c of id) n = Math.imul(n ^ c.charCodeAt(0), 16777619);
  n = Math.imul(n ^ (n >>> 15), 2246822507);
  n = Math.imul(n ^ (n >>> 13), 3266489909);
  return (n ^ (n >>> 16)) >>> 1 || 1;
}

/** The microphone of the master, around 0,0. @param {number} size */
export const micMark = (size) =>
  `<g transform="scale(${size / 24}) translate(-12 -12)" fill="none" stroke="var(--ez-accent-fg)" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></g>`;

/**
 * @param {Exclude<MasterView, 'lanes'>} name
 * @param {{ profiles: () => Profile[], answer: (id: string, ok: boolean) => void }} deps
 */
export function createScene(name, { profiles, answer }) {
  const world = h('div', { 'data-part': 'scene-world', 'aria-hidden': 'true' });
  const plates = h('ol', { 'data-part': 'scene-plates' });
  const rest = h('p', { 'data-part': 'scene-rest', hidden: true });
  const empty = h('p', { class: 'ez-faint', 'data-part': 'master-empty', hidden: true }, t('master.empty'));
  const stage = h('div', { 'data-part': 'scene-stage' }, world, plates);
  const frame = h('div', { 'data-part': 'scene-frame' }, stage);
  const el = h('section', { 'data-part': 'master-scene', 'data-scene': name }, frame, rest, empty);

  /** @type {Scene | null} */
  let scene = null;
  /** @type {MasterSession[]} */
  let sessions = [];
  let loaded = false;
  let gone = false;
  let drawnWorld = '';
  /** @type {Drawing} */
  let drawing = { height: 0, need: 0, svg: '', spots: [] };
  let zoom = 1;
  let drawnPlates = '';
  /** The colour of a session, kept while this scene is on screen. @type {Map<string, number>} */
  const colors = new Map();
  /** Where everything that moves was drawn last. @type {Map<string, [number, number]>} */
  let places = new Map();

  /** @param {MasterSession} s @returns {Actor} */
  function actor(s) {
    const state = laneState(s);
    const color = colors.get(s.id) ?? COLORS[colors.size % COLORS.length] ?? 5;
    colors.set(s.id, color);
    const { done, total } = s.steps ?? { done: 0, total: 0 };
    return {
      id: s.id,
      state,
      color,
      done,
      total,
      share: total ? done / total : state === 'done' ? 1 : state === 'idle' ? 0 : 0.5,
      workers: s.workers.map((w) =>
        w.status === 'completed' ? 'done' : w.status === 'failed' || w.status === 'stopped' ? 'failed' : 'run',
      ),
    };
  }

  /** @param {MasterSession} s @param {Actor} a */
  function plate(s, a) {
    const what = a.state === 'wait' ? s.approvals[0] : a.state === 'run' ? doing(s) : null;
    const account = profiles().find((p) => p.id === s.profileId)?.label ?? s.profileId;
    const title = [`${account}, ${s.model}`, ...s.workers.map((w) => w.description || w.subagentType || w.type)].join('\n');
    return h(
      'li',
      { 'data-part': 'scene-plate', 'data-session': s.id, 'data-status': a.state, title },
      h(
        'p',
        {},
        h('a', { 'data-part': 'plate-title', href: `#/s/${encodeURIComponent(s.id)}` }, s.title || t('sidebar.untitled')),
        h('span', { 'data-part': 'plate-status' }, mark(a.state), h('span', {}, stateText(s, a.state))),
      ),
      what || a.total
        ? h(
            'p',
            { 'data-part': 'plate-doing' },
            what?.tool ? h('b', {}, toolName(what.tool)) : null,
            what?.detail ? h('span', { class: 'ez-mono' }, what.detail) : null,
            a.total
              ? h(
                  'span',
                  { 'data-part': 'plate-steps', 'aria-label': t('master.steps', { done: a.done, total: a.total }) },
                  `${a.done}/${a.total}`,
                )
              : null,
          )
        : null,
      a.state === 'wait'
        ? h(
            'p',
            { 'data-part': 'plate-ask' },
            h(
              'button',
              { class: 'ez-btn', type: 'button', 'data-part': 'plate-allow', onclick: () => answer(s.id, true) },
              t('master.allow'),
            ),
            h(
              'button',
              { class: 'ez-btn', type: 'button', 'data-part': 'plate-deny', onclick: () => answer(s.id, false) },
              t('master.deny'),
            ),
          )
        : null,
    );
  }

  /** What stands somewhere else now goes there instead of jumping. */
  function move() {
    /** @type {typeof places} */
    const next = new Map();
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const node of /** @type {NodeListOf<SVGGElement>} */ (world.querySelectorAll('[data-move]'))) {
      const id = node.dataset.move ?? '';
      const [x = 0, y = 0] = (node.dataset.at ?? '').split(' ').map(Number);
      const was = places.get(id);
      next.set(id, [x, y]);
      if (was && !still && (was[0] !== x || was[1] !== y))
        node.animate([{ transform: `translate(${was[0] - x}px, ${was[1] - y}px)` }, { transform: 'none' }], {
          duration: MOVE_MS,
          easing: 'ease-in-out',
        });
    }
    places = next;
  }

  /** Moves plates that overlap down, from the top. @param {number} width @param {number} height */
  function spread(width, height) {
    /** @type {Array<{ l: number, r: number, t: number, b: number }>} */
    const taken = [];
    const all = /** @type {HTMLElement[]} */ ([...plates.children]).map((p) => {
      const w = p.offsetWidth;
      const { align } = p.dataset;
      return { p, l: p.offsetLeft - (align === 'start' ? 0 : align === 'end' ? w : w / 2), t: p.offsetTop, w, h: p.offsetHeight };
    });
    for (const it of all.sort((a, b) => a.t - b.t)) {
      const l = Math.max(6, Math.min(it.l, width - it.w - 6));
      let top = Math.max(6, it.t);
      for (let tries = 0; tries < all.length; tries++) {
        const hit = taken.find((o) => l < o.r && o.l < l + it.w && top < o.b && o.t < top + it.h);
        if (!hit) break;
        top = hit.b + 4;
      }
      top = Math.min(top, height - it.h - 6);
      it.p.style.translate = `${l - it.l}px ${top - it.t}px`;
      taken.push({ l, r: l + it.w, t: top, b: top + it.h });
    }
  }

  /** The largest at which everybody fits. @param {Scene} s @param {Actor[]} actors @param {number} width @param {number} height */
  function fit(s, actors, width, height) {
    for (const z of ZOOMS) {
      if (width / z < ZOOM_FROM) continue;
      const d = s.draw(actors, width / z, height / z);
      if (d.need <= height / z) return { zoom: z, drawing: d };
    }
    return { zoom: 1, drawing: s.draw(actors, width, height) };
  }

  function paint() {
    if (!scene || gone) return;
    const width = el.clientWidth;
    // on a phone the page scrolls and the scene is as high as what is in it
    const height = matchMedia('(max-width: 900px)').matches ? 480 : el.clientHeight;
    if (!width) return;
    const order = laneOrder(sessions);
    const awake = order.filter((s) => laneState(s) !== 'idle').slice(0, MAX_ACTORS);
    const shown = [...awake, ...order.filter((s) => laneState(s) === 'idle').slice(0, Math.min(MAX_IDLE, MAX_ACTORS - awake.length))];
    const actors = shown.map(actor);
    for (const id of colors.keys()) if (!sessions.some((s) => s.id === id)) colors.delete(id);
    empty.hidden = !loaded || sessions.length > 0;
    rest.hidden = shown.length === sessions.length;
    rest.textContent = t('master.more', { n: sessions.length - shown.length });

    // a tool that changes is only a word on a plate: the world is drawn again when something in it changes
    const key = JSON.stringify([actors, width, height]);
    const words = JSON.stringify([
      key,
      shown.map((s) => [s.title, s.action, s.approvals, s.model, s.profileId, s.workers.map((w) => w.description)]),
    ]);
    if (words === drawnPlates) return;
    drawnPlates = words;
    if (key !== drawnWorld) {
      drawnWorld = key;
      ({ zoom, drawing } = fit(scene, actors, width, height));
      frame.style.height = `${drawing.height * zoom}px`;
      stage.style.width = `${width / zoom}px`;
      stage.style.height = `${drawing.height}px`;
      stage.style.transform = zoom === 1 ? '' : `scale(${zoom})`;
      world.innerHTML = drawing.svg;
      move();
    }
    keepFocus(plates, 'data-session', () =>
      plates.replaceChildren(
        ...shown.map((s, i) => {
          const node = plate(s, /** @type {Actor} */ (actors[i]));
          const at = drawing.spots[i] ?? { x: 0, y: 0 };
          node.style.left = `${at.x}px`;
          node.style.top = `${at.y}px`;
          if (at.align) node.dataset.align = at.align;
          return node;
        }),
      ),
    );
    if (drawing.loose) spread(width / zoom, drawing.height);
  }

  let next = 0;
  const later = () => {
    cancelAnimationFrame(next);
    next = requestAnimationFrame(paint);
  };
  const size = new ResizeObserver(later);
  size.observe(el);
  SCENES[name]().then((s) => {
    scene = s;
    later();
  });

  return {
    el,
    name,
    /** @param {MasterSession[]} list @param {boolean} ready */
    draw(list, ready) {
      sessions = list;
      loaded = ready;
      later();
    },
    dispose() {
      gone = true;
      size.disconnect();
      cancelAnimationFrame(next);
    },
  };
}
