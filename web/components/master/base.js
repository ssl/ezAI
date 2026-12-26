// Base: a building per session, a floor for every step that is done and an outline for what is still to come. A crane works on it
// while the session runs; its subagents are the carts on the plot.
import { chance, hue, marks, micMark, mix, PLATE } from './scene.js';

const TILT = 0.7;
const FLOOR = 13;
const HALF = 56;
const PLOT = 100;

/** @param {Array<[number, number]>} p @param {string} fill @param {string} [more] */
const poly = (p, fill, more = '') =>
  `<polygon points="${p.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')}" fill="${fill}" ${more}/>`;
/** @param {number} x @param {number} y @param {number} r @returns {Array<[number, number]>} */
const diamond = (x, y, r) => [
  [x - r, y],
  [x, y + r * TILT],
  [x + r, y],
  [x, y - r * TILT],
];
/** A block seen from above its front corner. @param {number} x @param {number} y @param {number} r @param {number} tall @param {string} color */
function block(x, y, r, tall, color) {
  const v = r * TILT;
  return (
    poly(
      [
        [x - r, y],
        [x, y + v],
        [x, y + v - tall],
        [x - r, y - tall],
      ],
      mix(color, 62),
    ) +
    poly(
      [
        [x + r, y],
        [x, y + v],
        [x, y + v - tall],
        [x + r, y - tall],
      ],
      mix(color, 40),
    ) +
    poly(diamond(x, y - tall, r), mix(color, 86, 'white'))
  );
}

/** @param {import('./scene.js').Actor} a @param {number} x @param {number} y */
function building(a, x, y) {
  const color = a.state === 'idle' ? 'var(--ez-text-faint)' : hue(a.color);
  const [done, total] = a.total ? marks(a, 9) : [Math.round(a.share * 4), 4];
  const tone = a.state === 'wait' ? 'warning' : a.state === 'error' ? 'danger' : null;
  const lit = chance(x * 31 + y + 7);
  let out = poly(
    diamond(x, y, PLOT),
    tone ? `var(--ez-${tone}-soft)` : 'var(--ez-surface-2)',
    `stroke="var(--ez-${tone ?? 'border-strong'})"`,
  );
  let floors = '';
  for (let i = 0; i < done; i++) {
    const at = y - i * FLOOR;
    floors += block(x, at, HALF, FLOOR - 2, color);
    let bright = '';
    let dark = '';
    for (const k of [0.2, 0.42, 0.64, 0.86]) {
      const windows = `M${(x - HALF + HALF * k - 4).toFixed(1)} ${(at + HALF * TILT * k - 5).toFixed(1)}l7 5M${(x + HALF - HALF * k - 3).toFixed(1)} ${(at + HALF * TILT * k).toFixed(1)}l7 -5`;
      if (a.state !== 'error' && a.state !== 'limit' && lit() > 0.35) bright += windows;
      else dark += windows;
    }
    floors += `<path d="${bright}" stroke="var(--sc-light)" stroke-width="3"/><path d="${dark}" stroke="${mix(color, 25)}" stroke-width="3"/>`;
  }
  out += a.state === 'limit' ? `<g opacity=".6">${floors}</g>` : floors;
  const v = HALF * TILT;
  for (let i = done; i < total; i++)
    out += `<path d="M${x - HALF} ${y - i * FLOOR}v${-FLOOR}l${HALF} ${v}l${HALF} ${-v}v${FLOOR}M${x} ${y - i * FLOOR + v}v${-FLOOR}" fill="none" stroke="${color}" stroke-opacity=".5" stroke-dasharray="3 4"/>`;
  const roof = y - done * FLOOR;
  if (a.state === 'run') {
    const top = y - total * FLOOR;
    const cx = x + 72;
    out += `<g stroke="var(--ez-warning)" stroke-width="2.5" fill="none"><path d="M${cx} ${y + 8}V${top - 20}M${cx + 20} ${top - 13}L${cx - 72} ${top - 24}M${cx} ${top - 34}L${cx - 54} ${top - 22}M${cx} ${top - 34}l20 21"/></g>`;
    const load = Math.max(8, (total - done) * FLOOR);
    out += `<g class="bs-lift"><path d="M${cx - 60} ${top - 22}v${load}" stroke="var(--ez-warning)" stroke-width="1.2"/>${block(cx - 60, top - 18 + load, 10, 7, color)}</g>`;
  }
  if (a.state === 'done')
    out += `<path d="M${x} ${roof}v-36" stroke="var(--ez-text)" stroke-width="2"/><path class="sc-wave" d="M${x} ${roof - 36}h26l-7 8 7 8h-26z" fill="var(--ez-success)"/>`;
  if (a.state === 'error')
    out += `<g class="sc-smoke">${[0, 1, 2, 3].map((i) => `<circle cx="${x + 6 + i * 8}" cy="${roof - 14 - i * 16}" r="${8 + i * 4}" fill="var(--ez-danger)" opacity="${0.5 - i * 0.11}"/>`).join('')}</g>`;
  if (a.state === 'wait') out += `<path class="sc-pulse" d="M${x} ${roof - 58}l13 11-13 11-13-11z" fill="var(--ez-warning)"/>`;
  a.workers.slice(0, 4).forEach((state, i) => {
    const [dx, dy] = /** @type {[number, number]} */ (
      [
        [-76, 14],
        [76, 14],
        [-54, 30],
        [54, 30],
      ][i]
    );
    out += `<g${state === 'run' ? ' class="sc-hop"' : ''}>${block(x + dx, y + dy, 9, 8, state === 'done' ? 'var(--ez-success)' : state === 'failed' ? 'var(--ez-danger)' : 'var(--ez-text-muted)')}</g>`;
  });
  return out;
}

/** @type {import('./scene.js').Scene['draw']} */
export function draw(actors, w, h) {
  // few plots stay together around the tower instead of one long street
  const cols = Math.max(1, Math.min(Math.round(w / 344), Math.max(3, Math.ceil(Math.sqrt(actors.length + 1)) + 1)));
  const one = cols === 1;
  const U = Math.min(w / cols / 2, 190);
  const left = w / 2 - U * cols;
  const V = one ? 226 : 134;
  // the ground is a grid of diamonds: every other row lies half a plot further and is one shorter
  /** @type {Array<{ x: number, y: number, r: number, c: number }>} */
  const slots = [];
  for (let r = 0; slots.length < actors.length + 1; r++)
    for (let c = 0; c < (r % 2 && !one ? cols - 1 : cols); c++)
      slots.push({ x: left + U * (1 + 2 * c + (r % 2 && !one ? 1 : 0)), y: r * V, r, c });
  const center = Math.floor((cols - 1) / 2);
  const [tower] = slots.splice(center, 1);
  // the first in line stand next to the tower
  if (tower) slots.sort((a, b) => a.r - b.r || Math.abs(a.x - tower.x) - Math.abs(b.x - tower.x));
  const rows = slots[actors.length - 1]?.r ?? 0;
  const need = 170 + rows * V + 70 + PLATE.ask + 16;
  const height = Math.max(h, need);
  const top = 170 + (height - need) / 2;
  if (!tower) return { height, need, svg: '', spots: [] };
  const master = { x: tower.x, y: top };

  let ground = '';
  const beside = Math.ceil(left / (2 * U)) + 1;
  for (let r = -Math.ceil(top / V); (r - 1) * V + top < height; r++)
    for (let c = -beside; c < cols + beside; c++)
      ground += poly(
        diamond(left + U * (1 + 2 * c + (Math.abs(r) % 2 && !one ? 1 : 0)), top + r * V, Math.min(U, 200) - 22),
        'none',
        'stroke="var(--ez-border)"',
      );
  let roads = '';
  let front = '';
  /** @type {import('./scene.js').Spot[]} */
  const spots = [];
  actors.forEach((a, i) => {
    const slot = slots[i];
    if (!slot) return;
    const y = top + slot.y;
    if (!one) {
      // along the grid: first one way, then the other, and never up behind the tower
      const across = (slot.x - master.x) / U;
      const steps = across < 0 ? (across - slot.r) / 2 : (across + slot.r) / 2;
      const live = a.state === 'run' || a.state === 'wait';
      const color = a.state === 'wait' ? 'var(--ez-warning)' : live ? hue(a.color) : 'var(--ez-border-strong)';
      roads += `<path d="M${master.x} ${master.y}l${steps * U} ${Math.abs(steps) * V}L${slot.x} ${y}" stroke="${color}" stroke-width="${live ? 3 : 2}"${live ? ' stroke-dasharray="2 12"' : ' opacity=".5"'}/>`;
    }
    front += building(a, slot.x, y);
    spots.push({ x: slot.x, y: y + 56 });
  });
  const rings = [66, 96, 128].map(
    (r, i) =>
      `<ellipse cx="${master.x}" cy="${master.y}" rx="${r}" ry="${r * TILT}" fill="none" stroke="var(--ez-accent)" stroke-opacity="${0.6 - i * 0.18}" stroke-width="1.5"/>`,
  );
  const mast = `${rings.join('')}${block(master.x, master.y, 36, 24, 'var(--ez-text-faint)')}${block(master.x, master.y - 24, 22, 42, 'var(--ez-accent-solid)')}<g transform="translate(${master.x} ${master.y - 92})"><circle r="23" fill="var(--ez-accent-solid)" stroke="var(--ez-surface)" stroke-width="3"/>${micMark(26)}</g>`;
  return {
    height,
    need,
    svg: `<svg width="${w}" height="${height}">${ground}<g fill="none" stroke-linecap="round" stroke-linejoin="round">${roads}</g>${mast}${front}</svg>`,
    spots,
  };
}
