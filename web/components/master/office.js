// Office, in pixels: whoever works sits at a desk, whoever waits for you holds up a hand, whoever is done gets coffee and
// whoever rests lies on the couch. The lights in a desk are its steps, the robots beside it its subagents.
import { chance, marks, plateHeight } from './scene.js';

/** Screen pixels per pixel of the drawing. */
const PX = 3;
const CELL = 108;
const WALL = 58;

const HAIR = 6;
const SKIN = 4;

/** @param {string} name */
const c = (name) => `var(--px-${name})`;
/** @param {number} n */
const shirt = (n) => `var(--px-shirt-${n})`;
/** @param {number} x @param {number} y @param {number} w @param {number} h @param {string} color @param {number} [alpha] */
const box = (x, y, w, h, color, alpha) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${color}"${alpha ? ` opacity="${alpha}"` : ''}/>`;

/** @param {number} x @param {number} y @param {number} who @param {string} cloth @param {{ asleep?: boolean, hand?: boolean, legs?: boolean }} [o] */
function person(x, y, who, cloth, { asleep, hand, legs } = {}) {
  const skin = c(`skin-${who % SKIN}`);
  const hair = c(`hair-${who % HAIR}`);
  let out = '';
  if (legs)
    out +=
      box(x + 4, y + 26, 5, 8, c('trousers')) +
      box(x + 11, y + 26, 5, 8, c('trousers')) +
      box(x + 3, y + 33, 6, 2, c('dark')) +
      box(x + 11, y + 33, 6, 2, c('dark'));
  out +=
    box(x + 2, y + 13, 16, 13, cloth) +
    box(x, y + 15, 3, 10, cloth) +
    box(x + 17, y + 15, 3, 10, cloth) +
    box(x + 2, y + 13, 16, 2, c('white'), 0.18);
  out +=
    box(x + 8, y + 11, 4, 3, skin) +
    box(x + 4, y + 1, 12, 11, skin) +
    box(x + 3, y - 1, 14, 5, hair) +
    box(x + 3, y + 3, 2, 5, hair) +
    box(x + 15, y + 3, 2, 5, hair);
  if (who % 3 === 1) out += box(x + 2, y + 3, 2, 11, hair) + box(x + 16, y + 3, 2, 11, hair);
  out += asleep
    ? box(x + 6, y + 8, 3, 1, c('dark')) + box(x + 11, y + 8, 3, 1, c('dark'))
    : `<g class="px-look">${box(x + 7, y + 6, 2, 2, c('dark'))}${box(x + 12, y + 6, 2, 2, c('dark'))}</g>`;
  if (who % 3 === 2) out += box(x + 5, y + 5, 5, 4, c('dark'), 0.35) + box(x + 11, y + 5, 5, 4, c('dark'), 0.35);
  if (hand) out += `<g class="px-hand">${box(x + 17, y - 5, 4, 17, cloth)}${box(x + 17, y - 9, 4, 5, skin)}</g>`;
  return out;
}

/** @param {number} x @param {number} y */
const snore = (x, y) =>
  `<g class="sc-smoke">${box(x, y, 5, 1, c('white'))}${box(x + 3, y + 1, 1, 1, c('white'))}${box(x + 2, y + 2, 1, 1, c('white'))}${box(x, y + 3, 5, 1, c('white'))}</g>`;

/** @param {number} x @param {number} y @param {'run' | 'done' | 'failed'} state */
function robot(x, y, state) {
  const shell = state === 'done' ? c('ok') : state === 'failed' ? c('bad') : c('metal');
  return `<g${state === 'run' ? ' class="sc-hop"' : ''}>${box(x + 1, y + 1, 9, 7, shell)}${box(x + 3, y + 3, 2, 2, c('dark'))}${box(x + 6, y + 3, 2, 2, c('dark'))}${box(x + 5, y - 1, 1, 2, c('metal'))}${box(x + 4, y - 2, 3, 1, state === 'run' ? c('lamp') : shell)}${box(x + 2, y + 8, 2, 2, c('dark'))}${box(x + 7, y + 8, 2, 2, c('dark'))}</g>`;
}

/** @param {import('./scene.js').Actor} a @param {number} x @param {number} y @param {number} who */
function desk(a, x, y, who) {
  const off = a.state === 'limit';
  const screen = a.state === 'error' ? c('bad') : a.state === 'wait' ? c('ask') : off ? c('chair') : shirt(a.color);
  let out = box(x - 4, y + 34, 82, 12, c('shade')) + box(x + 24, y - 2, 24, 26, c('chair')) + box(x + 26, y - 4, 20, 4, c('chair-top'));
  out += person(x + 26, off ? y + 4 : y, who, shirt(a.color), { asleep: off, hand: a.state === 'wait' });
  out +=
    box(x, y + 21, 74, 8, c('desk')) +
    box(x, y + 21, 74, 1, c('desk-edge')) +
    box(x, y + 29, 74, 11, c('desk-front')) +
    box(x + 2, y + 40, 4, 5, c('desk-leg')) +
    box(x + 68, y + 40, 4, 5, c('desk-leg'));
  out += box(x + 50, y + 3, 21, 16, c('dark')) + box(x + 51, y + 4, 19, 13, screen) + box(x + 58, y + 19, 5, 3, c('metal'));
  if (off) out += box(x + 56, y + 10, 9, 2, c('bad')) + snore(x + 48, y - 5);
  else {
    out += box(x + 46, y + 21, 28, 5, screen, 0.25);
    for (let k = 0; k < 4; k++)
      out += `<g${a.state === 'run' ? ` class="px-type" style="animation-delay:${-k * 0.45}s"` : ''}>${box(x + 53, y + 6 + k * 3, 6 + ((k * 5 + who * 3) % 9), 1, c('dark'), 0.65)}</g>`;
  }
  out +=
    box(x + 27, y + 23, 18, 3, c('metal')) +
    box(x + 6, y + 18, 5, 5, c('white')) +
    box(x + 11, y + 19, 2, 3, c('white')) +
    box(x + 14, y + 20, 8, 2, c('paper'));
  const [done, total] = marks(a, 9);
  for (let k = 0; k < total; k++) out += box(x + 6 + k * 7, y + 33, 5, 3, k < done ? c('lamp') : c('desk-leg'));
  if (a.state === 'wait')
    out += `<g class="sc-hop">${box(x + 14, y - 14, 11, 12, c('ask'))}${box(x + 22, y - 2, 3, 3, c('ask'))}${box(x + 18, y - 12, 3, 5, c('dark'))}${box(x + 18, y - 6, 3, 2, c('dark'))}</g>`;
  if (a.state === 'error')
    out += `<g class="sc-smoke">${box(x + 52, y - 4, 6, 4, c('smoke'), 0.55)}${box(x + 58, y - 9, 8, 6, c('smoke'), 0.41)}${box(x + 54, y - 16, 10, 8, c('smoke'), 0.27)}</g>`;
  a.workers.slice(0, 6).forEach((state, k) => {
    out += robot(x + 77 + (k % 2) * 12, y + 12 + Math.floor(k / 2) * 12, state);
  });
  return out;
}

/** @param {import('./scene.js').Actor} a @param {number} x @param {number} y @param {number} who */
function coffee(a, x, y, who) {
  return (
    box(x + 34, y + 17, 42, 26, c('counter')) +
    box(x + 34, y + 14, 42, 4, c('metal')) +
    box(x + 56, y - 4, 15, 18, c('dark')) +
    box(x + 59, y, 9, 5, c('machine')) +
    box(x + 61, y + 8, 5, 5, c('white')) +
    box(x + 39, y + 9, 4, 5, c('white')) +
    box(x + 46, y + 9, 4, 5, c('white')) +
    person(x + 8, y + 8, who, shirt(a.color), { legs: true }) +
    box(x + 6, y + 25, 5, 5, c('white')) +
    `<g class="sc-smoke">${box(x + 7, y + 20, 1, 3, c('smoke'), 0.7)}${box(x + 9, y + 18, 1, 3, c('smoke'), 0.5)}</g>`
  );
}

/** @param {number} x @param {number} y @param {number} who */
function couch(x, y, who) {
  return (
    box(x - 4, y + 38, 82, 6, c('shade')) +
    box(x + 6, y + 14, 62, 24, c('couch-back')) +
    box(x + 6, y + 12, 62, 6, c('couch')) +
    box(x + 2, y + 19, 7, 22, c('couch')) +
    box(x + 65, y + 19, 7, 22, c('couch')) +
    box(x + 9, y + 31, 56, 9, c('couch-seat')) +
    person(x + 12, y + 7, who, c('metal'), { asleep: true }) +
    box(x + 10, y + 25, 44, 13, c('blanket')) +
    box(x + 10, y + 25, 44, 2, c('blanket-edge')) +
    snore(x + 34, y + 2)
  );
}

/** @param {number} x @param {number} y */
const plant = (x, y) =>
  box(x + 2, y + 14, 10, 9, c('pot')) +
  box(x + 1, y + 12, 12, 3, c('pot-edge')) +
  box(x + 5, y, 4, 13, c('leaf-dark')) +
  box(x, y + 3, 5, 6, c('leaf')) +
  box(x + 9, y + 1, 5, 6, c('leaf')) +
  box(x + 3, y - 4, 7, 6, c('leaf')) +
  box(x + 1, y + 8, 4, 4, c('leaf-dark')) +
  box(x + 10, y + 8, 4, 4, c('leaf-dark'));

/** @param {number} x @param {() => number} rnd */
function pane(x, rnd) {
  let out = box(x - 2, 9, 44, 36, c('trim')) + box(x, 11, 40, 32, c('sky')) + box(x, 11, 40, 10, c('sky-top'), 0.6);
  for (let i = 0; i < 6; i++) {
    const w = Math.min(5 + Math.floor(rnd() * 4), 40 - i * 7);
    const h = 6 + Math.floor(rnd() * 15);
    out += box(x + i * 7, 43 - h, w, h, c('city'));
    for (let k = 0; k < 4; k++)
      if (rnd() > 0.4) out += box(x + i * 7 + 1 + (k % 2) * 2, 45 - h + Math.floor(k / 2) * 4, 1, 1, c('city-light'));
  }
  return out + box(x + 19, 11, 2, 32, c('trim')) + box(x - 3, 45, 46, 2, c('metal'));
}

/** The board on the wall: the steps of whoever has a list. @param {import('./scene.js').Actor[]} actors @param {number} x */
function board(actors, x) {
  let out = box(x, 7, 60, 40, c('metal')) + box(x + 2, 9, 56, 36, c('paper'));
  actors
    .filter((a) => a.total)
    .slice(0, 7)
    .forEach((a, i) => {
      const [done, total] = marks(a, 9);
      const y = 12.5 + i * 4.6;
      out += box(x + 5, y, 6, 2, c('metal'));
      for (let k = 0; k < total; k++) out += box(x + 14 + k * 4.6, y, 3.4, 2, k < done ? shirt(a.color) : c('blank'));
    });
  return out;
}

/** @type {import('./scene.js').Scene['draw']} */
export function draw(actors, w, h) {
  const W = Math.ceil(w / PX);
  const cols = Math.max(1, Math.min(actors.length, Math.floor(W / CELL)));
  const colW = W / cols;
  /** @type {import('./scene.js').Spot[]} */
  const spots = [];
  let cast = '';
  let y = WALL + 6;
  for (let i = 0; i < actors.length; i += cols) {
    const line = actors.slice(i, i + cols);
    line.forEach((a, k) => {
      const x = Math.round(colW * (k + 0.5) - 48);
      const who = i + k;
      cast += a.state === 'done' ? coffee(a, x, y + 16, who) : a.state === 'idle' ? couch(x, y + 16, who) : desk(a, x, y + 16, who);
      spots.push({ x: Math.min((x + 37) * PX, w - 112), y: (y + 63) * PX });
    });
    y += 66 + Math.ceil(Math.max(...line.map(plateHeight)) / PX);
  }
  const H = Math.max(Math.ceil(h / PX), y + 4);

  let room = `<defs><pattern id="px-floor" width="32" height="32" patternUnits="userSpaceOnUse">${box(0, 0, 32, 32, c('floor'))}${box(0, 0, 16, 16, c('tile'))}${box(16, 16, 16, 16, c('tile'))}</pattern></defs>`;
  room +=
    box(0, 0, W, H, 'url(#px-floor)') +
    box(0, 0, W, WALL - 4, c('wall')) +
    box(0, 0, W, 4, c('wall-top')) +
    box(0, WALL - 4, W, 4, c('trim')) +
    box(0, WALL, W, 3, c('shade'));
  const mid = Math.round(W / 2 - 30);
  room += board(actors, mid);
  const rnd = chance(11);
  for (let x = mid - 60; x > 4; x -= 62) room += pane(x, rnd);
  for (let x = mid + 78; x < W - 44; x += 62) room += pane(x, rnd);
  // where the last row leaves the floor free
  if (H - y > 30) for (const x of [6, W - 20]) room += plant(x, H - 28);
  return {
    height: H * PX,
    need: (y + 4) * PX,
    svg: `<svg width="${W * PX}" height="${H * PX}" viewBox="0 0 ${W} ${H}" shape-rendering="crispEdges">${room}${cast}</svg>`,
    spots,
  };
}
