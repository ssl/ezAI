// Radar: every session is a plane on its way in, closer with every step; one that waits for you circles until it may land.
// The plates are the flight strips beside the screen, each on a line to its plane.
import { chance, hue, micMark, PLATE, plateHeight } from './scene.js';

/**
 * Plates in a column on either side, or below on a narrow screen, with the space in the middle for a scene where the sessions
 * are too close together to carry their own. `ends` is the inner edge of each plate and the way to the middle.
 * @param {import('./scene.js').Actor[]} actors @param {number} w @param {number} h
 */
function rails(actors, w, h) {
  const EDGE = 14;
  const GAP = 14;
  const wide = w >= 760;
  const sides = wide ? [actors.filter((_, i) => i % 2 === 0), actors.filter((_, i) => i % 2)] : [actors];
  const tall = sides.map((list) => list.reduce((sum, a) => sum + plateHeight(a) + GAP, 0));
  const middle = Math.min(w, 420);
  const need = wide ? Math.max(500, Math.max(...tall) + 28) : middle + Math.max(...tall) + 20;
  const height = Math.max(h, need);
  /** @type {Map<import('./scene.js').Actor, { spot: import('./scene.js').Spot, end: { x: number, y: number, dir: number } }>} */
  const found = new Map();
  sides.forEach((list, side) => {
    const air = wide ? Math.min(84, (height - 40 - (tall[side] ?? 0)) / Math.max(1, list.length)) : 0;
    let y = wide ? (height - (tall[side] ?? 0) - air * list.length + GAP + air) / 2 : middle;
    for (const a of list) {
      const mid = y + plateHeight(a) / 2;
      found.set(
        a,
        side
          ? { spot: { x: w - EDGE, y, align: 'end' }, end: { x: w - EDGE - PLATE.w, y: mid, dir: -1 } }
          : {
              spot: { x: wide ? EDGE : 58, y, align: 'start' },
              end: wide ? { x: EDGE + PLATE.w, y: mid, dir: 1 } : { x: 8, y: mid, dir: 1 },
            },
      );
      y += plateHeight(a) + GAP + air;
    }
  });
  const rail = EDGE + PLATE.w + 34;
  return {
    need,
    height,
    box: wide ? { x: rail, y: 0, w: w - rail * 2, h: height } : { x: 0, y: 0, w, h: middle },
    spots: actors.map((a) => found.get(a)?.spot ?? { x: 0, y: 0 }),
    ends: actors.map((a) => found.get(a)?.end ?? { x: 0, y: 0, dir: 1 }),
  };
}

/** @param {string} color */
const plane = (color) =>
  `<path d="M0-13q2.5 2 2.5 7l11 7v3.500L2.5 2 2 8.500l4 3v2L0 12l-6 1.500v-2l4-3L-2.5 2l-11 2.500V1l11-7q0-5 2.5-7z" fill="${color}"/>`;

/** @type {import('./scene.js').Scene['draw']} */
export function draw(actors, w, h) {
  const { spots, box, need, height, ends } = rails(actors, w, h);
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const R = Math.min(box.w, box.h) / 2 - 26;
  const at = (/** @type {number} */ deg, /** @type {number} */ r) => [
    cx + Math.sin((deg * Math.PI) / 180) * r,
    cy - Math.cos((deg * Math.PI) / 180) * r,
  ];
  const pt = (/** @type {number} */ deg, /** @type {number} */ r) =>
    at(deg, r)
      .map((v) => v?.toFixed(1))
      .join(' ');

  let out = `<defs><radialGradient id="rd-glass"><stop offset="0" stop-color="var(--rd-lit)"/><stop offset="1" stop-color="var(--rd-screen)"/></radialGradient><clipPath id="rd-clip"><circle cx="${cx}" cy="${cy}" r="${R}"/></clipPath><pattern id="rd-grid" width="34" height="34" patternUnits="userSpaceOnUse"><path d="M34 0H0V34" fill="none" stroke="var(--rd-line)" stroke-opacity=".07"/></pattern></defs><rect width="${w}" height="${height}" fill="var(--rd-desk)"/><rect width="${w}" height="${height}" fill="url(#rd-grid)"/>`;
  out += `<circle cx="${cx}" cy="${cy}" r="${R + 21}" fill="var(--rd-bezel)"/><circle cx="${cx}" cy="${cy}" r="${R + 21}" fill="none" stroke="var(--rd-line)" stroke-opacity=".3" stroke-width="1.5"/><circle cx="${cx}" cy="${cy}" r="${R}" fill="url(#rd-glass)"/>`;
  const rnd = chance(17);
  let land = '';
  for (const [deg, far, size] of /** @type {Array<[number, number, number]>} */ ([
    [52, 0.86, 0.5],
    [205, 0.92, 0.62],
    [318, 0.7, 0.24],
  ])) {
    const [lx = 0, ly = 0] = at(deg, R * far);
    let d = '';
    for (let i = 0; i < 26; i++) {
      const r = R * size * (0.72 + rnd() * 0.4);
      d += `${i ? 'L' : 'M'}${(lx + Math.cos((i / 26) * 6.283) * r).toFixed(1)} ${(ly + Math.sin((i / 26) * 6.283) * r * 0.8).toFixed(1)}`;
    }
    land += `<path d="${d}z"/>`;
  }
  out += `<g clip-path="url(#rd-clip)"><g fill="var(--rd-line)" fill-opacity=".07" stroke="var(--rd-line)" stroke-opacity=".4" stroke-width="1.3">${land}</g>`;
  let beam = '';
  for (let k = 0; k < 14; k++)
    beam += `<path d="M${cx} ${cy}L${pt(-4 * k - 4, R + 4)}A${R + 4} ${R + 4} 0 0 1 ${pt(-4 * k + 0.3, R + 4)}z" fill="var(--rd-line)" opacity="${(0.4 * (1 - k / 14) ** 1.6).toFixed(3)}"/>`;
  out += `<g class="rd-sweep" style="transform-origin:${cx}px ${cy}px">${beam}<path d="M${cx} ${cy}L${pt(0, R)}" stroke="var(--rd-line)" stroke-width="2"/></g></g>`;
  let dial = '';
  for (const k of [0.25, 0.5, 0.75, 1]) dial += `<circle cx="${cx}" cy="${cy}" r="${R * k}"/>`;
  dial += `<path d="M${cx - R} ${cy}h${2 * R}M${cx} ${cy - R}v${2 * R}" stroke-dasharray="2 6"/>`;
  let ticks = '';
  let text = '';
  for (let deg = 0; deg < 360; deg += 5) ticks += `M${pt(deg, R)}L${pt(deg, R - (deg % 30 ? 5 : 11))}`;
  for (let deg = 0; deg < 360; deg += 30) {
    const [x = 0, y = 0] = at(deg, R + 11);
    text += `<text x="${x.toFixed(1)}" y="${(y + 3.5).toFixed(1)}" text-anchor="middle">${String(deg).padStart(3, '0')}</text>`;
  }
  out += `<g fill="none" stroke="var(--rd-line)" stroke-opacity=".32">${dial}<path d="${ticks}" stroke-opacity=".8"/></g><g class="rd-text" fill="var(--rd-line)" opacity=".85">${text}</g>`;
  // the field in the middle: two runways and the way in
  out += `<g transform="translate(${cx} ${cy}) rotate(38)"><path d="M0 26V${R * 0.6}" stroke="var(--rd-line)" stroke-opacity=".5" stroke-dasharray="9 7"/><path d="M-11-48v88M11-36v88" stroke="var(--rd-line)" stroke-width="5"/></g><g transform="translate(${cx} ${cy})"><circle r="17" fill="var(--ez-accent-solid)" stroke="var(--rd-screen)" stroke-width="4"/>${micMark(20)}</g>`;

  let lines = '';
  let cast = '';
  let landed = 0;
  const narrow = w < 760;
  actors.forEach((a, i) => {
    const end = ends[i] ?? { x: 0, y: 0, dir: 1 };
    // a plane comes in from the side its strip is on, so the lines do not cross the whole screen
    const slope = Math.max(-68, Math.min(68, ((end.y - cy) / Math.max(1, box.h / 2)) * 62));
    let deg = narrow ? 25 + (i * 360) / actors.length : end.dir > 0 ? 270 - slope : 90 + slope;
    let r = R * (0.2 + 0.72 * (1 - a.share));
    if (a.state === 'idle') r = R * 0.95;
    if (a.state === 'done') {
      deg = 218 + (landed % 2 ? 0 : 180);
      r = 40 + Math.floor(landed / 2) * 24;
      landed++;
    }
    const [x = 0, y = 0] = at(deg, r);
    const tone =
      a.state === 'wait'
        ? 'var(--rd-amber)'
        : a.state === 'error' || a.state === 'limit'
          ? 'var(--rd-red)'
          : a.state === 'done'
            ? 'var(--rd-line)'
            : a.state === 'idle'
              ? 'var(--rd-dim)'
              : hue(a.color);
    const mid = end.x + end.dir * 20;
    // with the strips below the screen the plane is drawn again beside each
    if (narrow) lines += `<g transform="translate(30 ${end.y}) rotate(45) scale(1.15)" stroke="none">${plane(tone)}</g>`;
    else
      lines += `<path d="M${end.x} ${end.y}H${mid}L${x.toFixed(1)} ${y.toFixed(1)}" stroke="${tone}" stroke-opacity="${a.state === 'idle' ? 0.3 : 0.6}"/><circle cx="${end.x}" cy="${end.y}" r="3" fill="${tone}"/>`;
    let trail = '';
    if (a.state === 'run' || a.state === 'error')
      for (let k = 1; k < 7; k++)
        trail += `<circle cx="${at(deg + k * 1.6, r + k * 11)[0]?.toFixed(1)}" cy="${at(deg + k * 1.6, r + k * 11)[1]?.toFixed(1)}" r="${3.2 - k * 0.4}" fill="${tone}" opacity="${(0.75 - k * 0.1).toFixed(2)}"/>`;
    let body = '';
    if (a.state === 'wait')
      body += `<ellipse rx="33" ry="20" fill="none" stroke="${tone}" stroke-width="2" stroke-dasharray="5 5"/><circle class="sc-pulse" r="34" fill="${tone}"/>`;
    if (a.state === 'error')
      body += `<circle class="sc-pulse" r="27" fill="${tone}"/><path d="M-19-10v-9h9M19-10v-9h-9M-19 10v9h9M19 10v9h-9" fill="none" stroke="${tone}" stroke-width="2.5"/>`;
    if (a.state === 'limit')
      body += `<circle r="21" fill="none" stroke="${tone}" stroke-width="2.5"/><path d="M-15 15L15-15" stroke="${tone}" stroke-width="2.5"/>`;
    body += `<g transform="rotate(${a.state === 'done' ? 218 : a.state === 'wait' ? deg + 90 : (deg + 180).toFixed()}) scale(${a.state === 'idle' ? 0.75 : 1.15})">${plane(tone)}</g>`;
    a.workers.slice(0, 6).forEach((state, k) => {
      const fill = state === 'done' ? 'var(--rd-line)' : state === 'failed' ? 'var(--rd-red)' : tone;
      const side = k % 2 ? 1 : -1;
      const [dx, dy] = [side * (15 + Math.floor(k / 2) * 11), 13 + Math.floor(k / 2) * 11];
      body += `<g transform="rotate(${(deg + 180).toFixed()}) translate(${dx} ${dy})"><path${state === 'run' ? ' class="sc-blink"' : ''} d="M0-5l4 9-4-2-4 2z" fill="${fill}"/></g>`;
    });
    cast += `${trail}<g data-move="${encodeURIComponent(a.id)}" data-at="${x.toFixed(1)} ${y.toFixed(1)}"><g transform="translate(${x.toFixed(1)} ${y.toFixed(1)})">${body}</g></g>`;
  });
  out += `<g fill="none" stroke-width="1.5">${lines}</g>${cast}`;
  const shine = `<path d="M${pt(-62, R - 14)}A${R - 14} ${R - 14} 0 0 1 ${pt(-18, R - 14)}" fill="none" stroke="var(--rd-shine)" stroke-width="5" stroke-linecap="round"/>`;
  return { height, need, svg: `<svg width="${w}" height="${height}">${out}${shine}</svg>`, spots };
}
