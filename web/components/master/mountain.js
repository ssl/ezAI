// Mountain: everybody climbs, and how high is how far. The flag on the top is a session that is done, a tent under a cloud one
// that hit its limit, a flare one that broke; subagents climb along on the same rope.
import { chance, hue, micMark, mix, PLATE } from './scene.js';

/** Sessions at rest camp at the foot, a few of them. */
export const idle = 6;

const CAMP = 64;

/** @param {Array<[number, number]>} p @param {string} fill @param {string} [more] */
const poly = (p, fill, more = '') =>
  `<polygon points="${p.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')}" fill="${fill}" ${more}/>`;

/** @param {string} color @param {{ hand?: boolean }} [o] */
const climber = (color, { hand } = {}) =>
  `<path d="M-3-15l-5 14M3-15l6 10-1 5" stroke="var(--mt-boots)" stroke-width="5.5" stroke-linecap="round" fill="none"/><rect x="-7" y="-33" width="14" height="20" rx="6" fill="${color}"/><rect x="-13" y="-32" width="8" height="16" rx="3" fill="${mix(color, 55)}"/><circle cy="-40" r="7" fill="var(--mt-skin)"/><path d="M-8-41a8 8 0 0 1 16 0z" fill="var(--mt-snow)"/>${hand ? `<path class="px-hand" d="M6-28l9-16" stroke="${color}" stroke-width="5" stroke-linecap="round"/>` : `<path d="M5-27l9 6" stroke="${color}" stroke-width="5" stroke-linecap="round"/><path d="M15-28v28" stroke="var(--mt-snow)" stroke-width="1.6"/>`}`;
/** @param {string} color @param {boolean} lit */
const tent = (color, lit) =>
  `<path d="M-30 0 0-32 30 0z" fill="${color}"/><path d="M0-32 30 0H8z" fill="${mix(color, 55)}"/><path d="M-10 0 0-20 8 0z" fill="${lit ? 'var(--ez-warning)' : 'var(--mt-boots)'}"/>`;

/** @type {import('./scene.js').Scene['draw']} */
export function draw(actors, w, h) {
  const climbing = actors.filter((a) => a.state !== 'idle' && a.state !== 'done');
  const resting = actors.filter((a) => a.state === 'idle');
  const top = actors.filter((a) => a.state === 'done');
  const perRow = Math.max(1, Math.floor((w - 90) / 280));
  const camps = Math.max(1, Math.ceil(resting.length / perRow));
  const height = Math.max(h, 520 + camps * CAMP, climbing.length * (w < 720 ? 96 : 60) + 200 + camps * CAMP);
  const foot = height - 34 - camps * CAMP;
  const peak = { x: w * 0.55, y: 104 };
  /** A point of the mountain, from its foot (0) to the peak (1). @param {number} x @param {number} up @returns {[number, number]} */
  const at = (x, up) => [x * w, foot + 40 - (foot + 40 - peak.y) * up];
  const summit = /** @type {[number, number]} */ ([peak.x, peak.y]);

  const rock = (/** @type {number} */ n) => mix('var(--ez-profile-5)', n, 'var(--ez-surface)');
  const rnd = chance(7);
  let sky = '';
  for (let i = 0; i < 70; i++)
    sky += `<circle cx="${(rnd() * w).toFixed()}" cy="${(rnd() * foot * 0.55).toFixed()}" r="${(0.6 + rnd() * 0.9).toFixed(1)}" opacity="${(0.25 + rnd() * 0.5).toFixed(2)}"/>`;
  let out = `<defs><linearGradient id="mt-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${mix('var(--ez-profile-5)', 18, 'var(--ez-surface)')}"/><stop offset=".62" stop-color="${mix('var(--ez-accent)', 16, 'var(--ez-surface)')}"/><stop offset="1" stop-color="var(--ez-surface)"/></linearGradient><mask id="mt-moon"><rect width="100%" height="100%" fill="white"/><circle class="mt-bite" cx="${w * 0.13 + 14}" cy="112" r="28" fill="black"/></mask></defs><rect width="${w}" height="${height}" fill="url(#mt-sky)"/><g class="mt-stars" fill="var(--mt-snow)">${sky}</g><circle cx="${w * 0.13}" cy="120" r="32" fill="var(--mt-moon)" mask="url(#mt-moon)"/>`;
  out += poly(
    [
      at(0, 0.4),
      at(0.11, 0.56),
      at(0.19, 0.46),
      at(0.3, 0.66),
      at(0.42, 0.45),
      at(0.7, 0.47),
      at(0.81, 0.64),
      at(0.91, 0.51),
      at(1, 0.6),
      [w, height],
      [0, height],
    ],
    rock(13),
  );
  out += poly(
    [at(0, 0.22), at(0.12, 0.4), at(0.24, 0.27), at(0.38, 0.45), at(0.69, 0.34), at(0.84, 0.47), at(1, 0.3), [w, height], [0, height]],
    rock(18),
  );
  out += poly(
    [
      at(0.03, 0),
      at(0.17, 0.23),
      at(0.23, 0.27),
      at(0.31, 0.49),
      at(0.365, 0.54),
      at(0.44, 0.77),
      at(0.48, 0.81),
      summit,
      at(0.615, 0.83),
      at(0.665, 0.76),
      at(0.73, 0.55),
      at(0.79, 0.47),
      at(0.85, 0.27),
      at(0.91, 0.19),
      at(0.98, 0),
    ],
    rock(30),
  );
  out += poly(
    [
      summit,
      at(0.615, 0.83),
      at(0.665, 0.76),
      at(0.73, 0.55),
      at(0.79, 0.47),
      at(0.85, 0.27),
      at(0.91, 0.19),
      at(0.98, 0),
      at(0.6, 0),
      at(0.55, 0.24),
      at(0.59, 0.4),
      at(0.535, 0.58),
      at(0.572, 0.76),
    ],
    rock(22),
  );
  out += poly(
    [at(0.31, 0.49), at(0.365, 0.54), at(0.44, 0.77), at(0.46, 0.6), at(0.4, 0.45), at(0.42, 0.27), at(0.33, 0.12), at(0.29, 0.31)],
    rock(36),
  );
  out += poly(
    [
      summit,
      at(0.48, 0.81),
      at(0.46, 0.77),
      at(0.495, 0.78),
      at(0.51, 0.72),
      at(0.535, 0.79),
      at(0.555, 0.7),
      at(0.576, 0.79),
      at(0.604, 0.75),
      at(0.615, 0.83),
    ],
    'var(--mt-snow)',
  );
  for (const share of [0.25, 0.5, 0.75]) {
    const y = foot - (foot - peak.y) * share;
    out += `<path d="M0 ${y}H${w}" stroke="var(--ez-text)" stroke-opacity=".16" stroke-dasharray="2 8"/><text x="${w - 12}" y="${y - 7}" text-anchor="end" fill="var(--ez-text-faint)">${share * 100}%</text>`;
  }
  out += poly(
    [
      [0, foot + 22],
      [w * 0.18, foot - 8],
      [w * 0.42, foot + 12],
      [w * 0.64, foot - 10],
      [w * 0.86, foot + 14],
      [w, foot - 8],
      [w, height],
      [0, height],
    ],
    rock(10),
  );

  /** @type {Map<string, import('./scene.js').Spot>} */
  const spots = new Map();
  let paths = '';
  let cast = '';
  climbing.forEach((a, i) => {
    const color = hue(a.color);
    const start = w * (climbing.length === 1 ? 0.42 : 0.14 + (0.72 * i) / (climbing.length - 1));
    const y = foot - (foot - peak.y) * Math.min(a.share, 0.96) * 0.97;
    // every route winds its own way and they all meet at the top
    const x = (/** @type {number} */ up) => start + (peak.x - start) * up ** 1.35 + Math.sin(up * 15 + i * 2) * 20 * (1 - up);
    const share = (/** @type {number} */ py) => (foot - py) / (foot - peak.y);
    let been = '';
    let next = '';
    for (let py = foot; py > peak.y + 20; py -= 26) {
      const point = `${x(share(py)).toFixed(1)},${py.toFixed(1)} `;
      if (py > y) been += point;
      else next += point;
    }
    const cx = x(share(y));
    const here = `${cx.toFixed(1)},${y.toFixed(1)} `;
    paths += `<polyline points="${here}${next}" stroke-opacity=".4" stroke-width="1.8" stroke-dasharray="2 7" stroke="${color}"/><polyline points="${been}${here}" stroke="${color}" stroke-width="3"/>`;
    a.workers.slice(0, 5).forEach((state, k) => {
      const py = y + 30 + k * 26;
      if (py > foot + 10) return;
      const cloth = state === 'done' ? 'var(--ez-success)' : state === 'failed' ? 'var(--ez-danger)' : mix(color, 70, 'white');
      cast += `<g transform="translate(${x(share(py)).toFixed(1)} ${py.toFixed(1)}) scale(.62)"><g${state === 'run' ? ' class="mt-climb"' : ''}>${climber(cloth)}</g></g>`;
    });
    const body =
      a.state === 'limit'
        ? tent(color, true)
        : `<g${a.state === 'run' ? ' class="mt-climb"' : ''}>${climber(color, { hand: a.state === 'wait' })}</g>`;
    const sign =
      a.state === 'wait'
        ? '<circle class="sc-pulse" cy="-20" r="44" fill="var(--ez-warning)"/>'
        : a.state === 'limit'
          ? '<path d="M-34-56a13 13 0 0 1 13-13 18 18 0 0 1 34-3 14 14 0 0 1 8 27h-44a11 11 0 0 1-11-11z" fill="var(--ez-text-faint)"/>'
          : a.state === 'error'
            ? '<path d="M17-44q10-40 30-60" fill="none" stroke="var(--ez-danger)" stroke-width="2.5" stroke-dasharray="3 5"/><circle class="sc-pulse" cx="48" cy="-106" r="16" fill="var(--ez-danger)"/><circle cx="48" cy="-106" r="6" fill="var(--ez-danger)"/>'
            : '';
    cast += `<g data-move="${encodeURIComponent(a.id)}" data-at="${cx.toFixed(1)} ${y.toFixed(1)}"><g transform="translate(${cx.toFixed(1)} ${y.toFixed(1)})">${sign}${body}</g></g>`;
    const left = cx > w - PLATE.w - 30 || (cx < peak.x && cx > PLATE.w + 40);
    spots.set(a.id, { x: cx + (left ? -26 : 26), y: y - 46, align: left ? 'end' : 'start' });
  });
  // the first on the peak itself, the others down the ridges beside it
  top.forEach((a, i) => {
    const side = i % 2 ? -1 : 1;
    const down = Math.ceil(i / 2);
    const x = peak.x + side * down * 26;
    const y = peak.y + 2 + down * 58;
    if (!i)
      cast += `<g transform="translate(${x + 14} ${y})"><path d="M0 0V-60" stroke="var(--ez-text)" stroke-width="2.5"/><path class="sc-wave" d="M0-60h34l-9 10 9 10H0z" fill="var(--ez-success)"/></g>`;
    cast += `<g data-move="${encodeURIComponent(a.id)}" data-at="${x} ${y}"><g transform="translate(${x} ${y})">${climber(hue(a.color))}</g></g>`;
    spots.set(a.id, { x: x + side * (i ? 26 : 58), y: y - 58, align: side > 0 ? 'start' : 'end' });
  });
  resting.forEach((a, i) => {
    const x = 116 + (i % perRow) * 280;
    const y = foot + 66 + Math.floor(i / perRow) * CAMP;
    cast += `<g transform="translate(${x} ${y})">${tent('var(--ez-text-faint)', false)}</g>`;
    spots.set(a.id, { x: x + 38, y: y - 34, align: 'start' });
  });
  const hut = `<g transform="translate(46 ${foot + 62})"><path d="M-22 0-12-38h24L22 0z" fill="var(--ez-surface)" stroke="var(--ez-border-strong)"/><g transform="translate(0 -50)"><circle r="20" fill="var(--ez-accent-solid)"/>${micMark(24)}</g></g>`;
  return {
    height,
    svg: `<svg width="${w}" height="${height}">${out}<g fill="none" stroke-linejoin="round" stroke-linecap="round">${paths}</g>${hut}${cast}</svg>`,
    spots: actors.map((a) => spots.get(a.id) ?? { x: 0, y: 0 }),
    loose: true,
  };
}
