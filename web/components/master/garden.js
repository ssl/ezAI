// Greenhouse: a plant per session. It grows a pair of leaves with every step and flowers when it is done; bees are its
// subagents. One that waits for you hangs its head until it gets water.
import { chance, hue, marks, micMark, mix, plateHeight, seedOf } from './scene.js';

const CELL = 232;
const GROW = 112;
const POT = 46;
const TOP = 84;

/** A flower around 0,0. @param {number} kind @param {string} color */
function bloom(kind, color) {
  const dark = mix(color, 68);
  const light = mix(color, 60, 'white');
  const petals = (/** @type {number} */ n, /** @type {string} */ d, /** @type {string} */ fill) =>
    Array.from({ length: n }, (_, i) => `<path d="${d}" transform="rotate(${((360 / n) * i).toFixed(1)})" fill="${fill}"/>`).join('');
  if (kind === 0)
    return `${petals(10, 'M0 0q-9-14 0-31 9 17 0 31z', color)}<circle r="9.5" fill="var(--gd-pollen)"/><circle r="5" fill="var(--gd-seed)" opacity=".35"/>`;
  if (kind === 1)
    return `<path d="M-19-22q0 34 19 34t19-34l-9 9-10-15-10 15z" fill="${color}"/><path d="M-9-13l9-15 10 15q-2 20-10 25-8-5-9-25z" fill="${light}"/>`;
  if (kind === 2)
    return `${petals(14, 'M0 0q-6-16 0-34 6 18 0 34z', color)}${petals(14, 'M0 0q-4-12 0-24 4 12 0 24z', light)}<circle r="12" fill="var(--gd-seed)"/>`;
  if (kind === 3)
    return `${petals(5, 'M0 0c-20-8-17-29 0-29s20 21 0 29z', color)}${petals(5, 'M0 0c-10-5-9-16 0-16s10 11 0 16z', light)}<circle r="5" fill="var(--gd-pollen)"/>`;
  return `<circle r="23" fill="${dark}"/>${petals(7, 'M0-6c-13-1-14-18 0-19s14 18 0 19z', color)}${petals(5, 'M0 0c-9-2-9-13 0-14s9 12 0 14z', light)}<circle r="4" fill="${dark}"/>`;
}

/** @param {'run' | 'done' | 'failed'} state */
const bee = (state) =>
  `<ellipse cx="-3" cy="-7" rx="5" ry="7" transform="rotate(-24)" fill="var(--gd-wing)" opacity=".85"/><ellipse cx="4" cy="-7" rx="5" ry="7" transform="rotate(18)" fill="var(--gd-wing)" opacity=".85"/><ellipse rx="9.5" ry="6.5" fill="${state === 'done' ? 'var(--ez-success)' : state === 'failed' ? 'var(--ez-danger)' : 'var(--gd-pollen)'}"/><path d="M-3-6v12M2-6.500v13" stroke="var(--gd-seed)" stroke-width="2.5"/><circle cx="7" cy="-1" r="1.3" fill="var(--gd-seed)"/>`;

/** The plant from the rim of its pot, 0,0. @param {import('./scene.js').Actor} a */
function plant(a) {
  const seed = seedOf(a.id);
  const color = hue(a.color);
  const sick = a.state === 'error';
  const green = sick ? 'var(--gd-dry)' : 'var(--gd-leaf)';
  const deep = sick ? 'var(--gd-dry-dark)' : 'var(--gd-leaf-dark)';
  if (a.state === 'idle')
    return `<path d="M0 0q-2-10 0-18" stroke="${green}" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M0-17q-14 1-15-11 14-2 15 11zM0-17q13 0 14-10-13-2-14 10z" fill="${green}"/><g class="sc-smoke" stroke="var(--ez-text-muted)" stroke-width="2" fill="none"><path d="M19-34h7l-7 8h7M30-48h9l-9 10h9"/></g>`;
  const tall = 26 + (GROW - 26) * a.share;
  const [done] = a.total ? marks(a, 8) : [Math.round(a.share * 5)];
  const droop = a.state === 'wait';
  const lean = (seed % 2 ? 1 : -1) * 9;
  const x = (/** @type {number} */ k) => Math.sin(k * Math.PI) * lean;
  let out = `<path d="M0 0Q${lean * 2} ${-tall / 2} 0 ${-tall}${droop ? 'q2-15 17-12 11 3 10 16' : ''}" stroke="${deep}" stroke-width="5.5" fill="none" stroke-linecap="round"/>`;
  const wide = 0.72 + (seed % 5) * 0.09;
  for (let i = 0; i < done; i++) {
    const k = (i + 0.7) / (done + 0.6);
    const size = (1.15 - k * 0.45) * wide;
    const fall = droop ? 34 : sick ? 52 : -14 - k * 16;
    for (const side of [-1, 1])
      out += `<g transform="translate(${x(k).toFixed(1)} ${(-tall * k - (side > 0 ? 5 : 0)).toFixed(1)}) scale(${(side * size).toFixed(2)} ${size.toFixed(2)}) rotate(${fall})"><path d="M0 0C8-17 30-19 45-3 31 11 11 10 0 0z" fill="${side > 0 ? green : deep}"/><path d="M3 0Q20-6 38-3" stroke="var(--gd-vein)" stroke-opacity=".35" stroke-width="1.5" fill="none"/></g>`;
  }
  const head = droop ? `translate(27 ${-tall + 8}) rotate(150)` : `translate(0 ${-tall})`;
  if (a.state === 'done') out += `<g transform="${head}"><g class="mt-climb">${bloom(seed % 5, color)}</g></g>`;
  else if (sick)
    out += `<g transform="${head} rotate(70)"><path d="M-7 0q0-16 7-20 7 4 7 20z" fill="var(--gd-dry-dark)"/></g><path d="M34 8q10-6 16 0-8 6-16 0zM-48 11q10-6 16 0-8 6-16 0z" fill="var(--gd-dry)"/>`;
  else
    out += `<g transform="${head}"><g${a.state === 'run' ? ' class="mt-climb"' : ''}><path d="M-10 0q-3-20 10-28 13 8 10 28-10 6-20 0z" fill="${color}"/><path d="M-10 1q-2-12 4-17 2 9 6 11 4-2 6-11 6 5 4 17-10 6-20 0z" fill="${green}"/></g></g>`;
  return out;
}

/** @type {import('./scene.js').Scene['draw']} */
export function draw(actors, w, h) {
  const cols = Math.max(1, Math.min(Math.max(1, actors.length), Math.floor(w / CELL)));
  /** @type {Array<import('./scene.js').Actor[]>} */
  const rows = [];
  for (let i = 0; i < actors.length; i += cols) rows.push(actors.slice(i, i + cols));
  const rowHeight = (/** @type {import('./scene.js').Actor[]} */ row) => GROW + POT + 62 + Math.max(...row.map(plateHeight));
  const need = rows.reduce((sum, row) => sum + rowHeight(row), TOP + 8);
  const height = Math.max(h, need);
  const air = rows.length ? Math.min(56, (height - need) / rows.length) : 0;

  let back = `<defs><linearGradient id="gd-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--gd-sky-top)"/><stop offset="1" stop-color="var(--gd-sky)"/></linearGradient><radialGradient id="gd-lamp"><stop offset="0" stop-color="var(--gd-glow)" stop-opacity=".6"/><stop offset="1" stop-color="var(--gd-glow)" stop-opacity="0"/></radialGradient></defs><rect width="${w}" height="${height}" fill="url(#gd-sky)"/>`;
  const rnd = chance(5);
  for (let i = 0; i < 46; i++)
    back += `<circle class="gd-star" cx="${(rnd() * w).toFixed()}" cy="${(rnd() * height * 0.55).toFixed()}" r="${(0.6 + rnd()).toFixed(1)}" fill="var(--gd-wing)" opacity="${(0.2 + rnd() * 0.5).toFixed(2)}"/>`;
  back += `<circle cx="${w * 0.84}" cy="${height * 0.2}" r="34" fill="var(--gd-disc)"/>`;
  for (const [lift, fill] of /** @type {Array<[number, string]>} */ ([
    [0.52, 'var(--gd-hill-far)'],
    [0.36, 'var(--gd-hill)'],
  ])) {
    let d = `M0 ${height}`;
    for (let x = 0; x <= w + 70; x += 70) d += `L${x} ${(height * (1 - lift) + Math.sin(x / 130 + lift * 20) * 26).toFixed()}`;
    back += `<path d="${d}V${height}z" fill="${fill}"/>`;
  }
  const bars = Math.max(2, Math.round(w / 200));
  let frame = `M0 ${TOP - 32}Q${w / 2} ${TOP - 110} ${w} ${TOP - 32}M0 ${TOP - 20}Q${w / 2} ${TOP - 98} ${w} ${TOP - 20}`;
  for (let i = 1; i < bars; i++) frame += `M${(w * i) / bars} 0V${height}`;
  back += `<path d="${frame}" fill="none" stroke="var(--gd-frame)" stroke-width="5"/>`;
  for (let i = 0; i < bars; i++)
    back += `<path d="M${(w * (i + 0.2)) / bars} ${height}l${w / bars / 2.6} ${-height}h${w / bars / 7}l${-w / bars / 2.6} ${height}z" fill="var(--gd-wing)" opacity=".04"/>`;
  for (let i = 0; i < bars; i++) {
    if (Math.abs((i + 0.5) / bars - 0.5) < 0.09) continue;
    const x = (w * (i + 0.5)) / bars;
    const drop = 26 + rnd() * 20;
    let vines = '';
    for (let k = -3; k <= 3; k++) {
      const len = 16 + rnd() * 30;
      vines += `<path d="M${k * 7} ${drop + 12}q${k * 3} ${len / 2} ${k * 4} ${len.toFixed()}" stroke="var(--gd-leaf-dark)" stroke-width="3" fill="none"/><circle cx="${k * 11}" cy="${(drop + 12 + len).toFixed()}" r="5" fill="var(--gd-leaf)"/><circle cx="${k * 9}" cy="${(drop + 10 + len / 2).toFixed()}" r="4.5" fill="var(--gd-leaf-dark)"/>`;
    }
    back += `<g transform="translate(${x.toFixed()} 0)"><path d="M0 0L-18 ${drop}M0 0L18 ${drop}" stroke="var(--gd-frame)" stroke-width="2"/>${vines}<path d="M-22 ${drop}h44q-3 19-22 19t-22-19z" fill="var(--gd-pot)"/></g>`;
  }
  const lamp = `<g transform="translate(${w / 2} 0)"><circle cy="58" r="150" fill="url(#gd-lamp)"/><path d="M0 0v26" stroke="var(--gd-frame)" stroke-width="4"/><path d="M-34 42q4-20 34-20t34 20z" fill="var(--gd-frame)"/><circle cy="52" r="23" fill="var(--ez-accent-solid)"/><g transform="translate(0 52)">${micMark(26)}</g></g>`;

  let cast = '';
  /** @type {import('./scene.js').Spot[]} */
  const spots = [];
  let y = TOP;
  for (const row of rows) {
    const tall = rowHeight(row) + air;
    const shelf = y + air + GROW + POT + 40;
    cast += `<rect y="${shelf + 13}" width="${w}" height="16" fill="var(--gd-shade)"/><rect y="${shelf}" width="${w}" height="13" fill="var(--gd-wood)"/><rect y="${shelf}" width="${w}" height="3" fill="var(--gd-wood-lit)"/>`;
    row.forEach((a, i) => {
      const x = (w / cols) * (i + 0.5) + (row.length < cols && rows.length === 1 ? ((cols - row.length) * w) / cols / 2 : 0);
      const seed = seedOf(a.id);
      const rim = shelf - POT;
      const color = hue(a.color);
      const glaze = seed % 3 === 0 ? 'var(--gd-pot)' : seed % 3 === 1 ? mix(color, 45, 'var(--gd-clay)') : 'var(--gd-clay)';
      const total = a.total && a.total <= 14 ? a.total : 0;
      if (total) {
        cast += `<path d="M${x - 72} ${shelf}V${rim - GROW - 6}" stroke="var(--gd-cane)" stroke-width="4" stroke-linecap="round"/>`;
        for (let k = 1; k <= total; k++)
          cast += `<path d="M${x - 78} ${(rim - 26 - ((GROW - 26) * k) / total).toFixed(1)}h12" stroke="${k <= a.done ? (a.state === 'done' ? 'var(--ez-success)' : color) : 'var(--gd-cane-off)'}" stroke-width="4" stroke-linecap="round"/>`;
      }
      if (a.state === 'wait') cast += `<circle class="sc-pulse" cx="${x}" cy="${rim - 40}" r="70" fill="var(--ez-warning)"/>`;
      cast += `<g transform="translate(${x} ${rim})"><ellipse cy="${POT}" rx="36" ry="5" fill="var(--gd-shade)"/>${plant(a)}<path d="M-28 4h56l-7 ${POT - 4}h-42z" fill="${glaze}"/><path d="M10 4h18l-7 ${POT - 4}h-14z" fill="var(--gd-shade)"/><rect x="-33" y="-6" width="66" height="13" rx="3" fill="${mix('var(--gd-wing)', 14, glaze)}"/>`;
      if (seed % 3 === 0)
        cast +=
          '<path d="M-22 22l6 6 6-6 6 6 6-6 6 6 6-6 6 6" stroke="var(--gd-wing)" stroke-opacity=".5" stroke-width="2.5" fill="none"/>';
      if (seed % 3 === 1) cast += '<path d="M-24 20h48M-23 27h46" stroke="var(--gd-wing)" stroke-opacity=".4" stroke-width="3"/>';
      if (a.state === 'limit')
        cast += `<path d="M-52 ${POT}V-74q0-50 52-50t52 50V${POT}z" fill="var(--gd-wing)" fill-opacity=".13" stroke="var(--gd-wing)" stroke-opacity=".65" stroke-width="2.5"/><path d="M-39-20v-52q0-28 20-36" stroke="var(--gd-wing)" stroke-opacity=".6" stroke-width="4" fill="none" stroke-linecap="round"/><circle cy="-130" r="6" fill="var(--gd-wing)" fill-opacity=".6"/>`;
      if (a.state === 'wait')
        cast += `<g class="sc-hop"><path d="M70-70q-15 19-15 28a15 15 0 0 0 30 0q0-9-15-28z" fill="var(--gd-water)"/><path d="M62-42q0 8 8 9" stroke="var(--gd-wing)" stroke-width="3" fill="none" stroke-linecap="round"/></g>`;
      a.workers.slice(0, 6).forEach((state, k) => {
        const [bx, by] = /** @type {[number, number]} */ (
          [
            [62, -88],
            [-50, -62],
            [76, -52],
            [-44, -108],
            [56, -16],
            [30, -124],
          ][k]
        );
        cast += `<g transform="translate(${bx} ${by}) scale(${k % 2 ? 0.95 : 1.05})"><g${state === 'run' ? ' class="sc-hop"' : ''}>${bee(state)}</g></g>`;
      });
      cast += '</g>';
      spots.push({ x: Math.max(112, Math.min(x, w - 112)), y: shelf + 17 });
    });
    y += tall;
  }
  return { height, need, svg: `<svg width="${w}" height="${height}">${back}${lamp}${cast}</svg>`, spots };
}
