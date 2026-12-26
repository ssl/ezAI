// Metro: a line per session out of the master's station. The steps are the stops, the train is where the session is now, and
// its subagents are on a siding under it.
import { hue, marks, micMark, PLATE, plateHeight } from './scene.js';

const GAP = 22;
const LANE = 13;
const BEND = 34;

/** @param {import('./scene.js').Actor} a */
const rowHeight = (a) => plateHeight(a) + (a.workers.length ? 62 : 38) + GAP;

/** A path of straight pieces with round corners. @param {Array<[number, number]>} p */
function rounded(p) {
  let d = '';
  p.forEach(([x, y], i) => {
    const [a, b] = [p[i - 1], p[i + 1]];
    if (!a || !b) {
      d += `${i ? 'L' : 'M'}${x} ${y}`;
      return;
    }
    const part = (/** @type {[number, number]} */ q) => {
      const l = Math.hypot(q[0] - x, q[1] - y) || 1;
      const k = Math.min(18, l / 2) / l;
      return `${(x + (q[0] - x) * k).toFixed(1)} ${(y + (q[1] - y) * k).toFixed(1)}`;
    };
    d += `L${part(a)}Q${x} ${y} ${part(b)}`;
  });
  return d;
}

/** @type {import('./scene.js').Scene['draw']} */
export function draw(actors, w, h) {
  const two = w >= 720;
  // the lines are dealt over the two sides, so what comes first is near the top of either
  const sides = two ? [actors.filter((_, i) => i % 2 === 0), actors.filter((_, i) => i % 2)] : [actors];
  const tall = sides.map((list) => list.reduce((sum, a) => sum + rowHeight(a), 0));
  const need = Math.max(...tall) + 40 + (two ? 0 : 90);
  const height = Math.max(h, need);
  // the rows use the height there is
  const air = sides.map((list, i) => (two ? Math.min(90, Math.max(0, height * 0.86 - (tall[i] ?? 0)) / Math.max(1, list.length)) : 0));
  const hub = { x: two ? w / 2 : 52, y: two ? height / 2 : 48 };
  let lines = '';
  let stops = '';
  let trains = '';
  /** @type {Map<string, import('./scene.js').Spot>} */
  const spots = new Map();

  sides.forEach((list, side) => {
    const dir = two && side === 0 ? -1 : 1;
    const more = air[side] ?? 0;
    let y = two ? (height - (tall[side] ?? 0) - more * list.length) / 2 + more / 2 : 100;
    const rows = list.map((a) => {
      const line = y + plateHeight(a) + 20;
      y += rowHeight(a) + more;
      return { a, line };
    });
    const up = rows.filter((r) => r.line < hub.y - BEND);
    const down = rows.filter((r) => r.line > hub.y + BEND).reverse();
    for (const { a, line } of rows) {
      const color = a.state === 'idle' ? 'var(--ez-text-faint)' : hue(a.color);
      const nth = Math.max(
        up.findIndex((r) => r.a === a),
        down.findIndex((r) => r.a === a),
      );
      const end = dir < 0 ? 30 : w - 30;
      // the line that goes furthest leaves nearest the middle, so none crosses another
      const x0 = hub.x + dir * (nth < 0 ? 0 : 8 + nth * LANE);
      const bend = Math.sign(line - hub.y) * BEND;
      /** @type {Array<[number, number]>} */
      const path =
        nth < 0
          ? [
              [hub.x, hub.y],
              [hub.x + dir * 60, hub.y],
              [hub.x + dir * (60 + Math.abs(line - hub.y)), line],
              [end, line],
            ]
          : [
              [x0, hub.y],
              [x0, line - bend],
              [x0 + dir * BEND, line],
              [end, line],
            ];
      const from = dir < 0 ? Math.min(x0 - 90, w / 2 - 70 - list.length * LANE) : Math.max(x0 + 90, hub.x + 70 + list.length * LANE);
      const at = (/** @type {number} */ share) => from + (end - from) * share;
      const [done, total] = marks(a, 12);
      const here = at(a.total ? (a.state === 'run' ? Math.min((done + 0.5) / total, 1) : done / total) : a.share);
      const known = path.slice(0, -1);
      lines += `<path d="${rounded(path)}" stroke="${color}" stroke-width="8" opacity=".28"/>`;
      if (a.state !== 'idle') lines += `<path d="${rounded([...known, [here, line]])}" stroke="${color}" stroke-width="8"/>`;
      for (let i = 1; i <= (total || 1); i++) {
        const last = i === (total || 1);
        const on = total ? i <= done : a.state === 'done';
        stops += `<circle cx="${at(total ? i / total : 1).toFixed(1)}" cy="${line}" r="${last ? 9 : 6}" fill="${on ? 'var(--ez-text)' : 'var(--ez-surface)'}" stroke="${on ? 'var(--ez-surface)' : color}" stroke-width="3"/>`;
      }
      if (a.workers.length) {
        const list = a.workers.slice(0, 8);
        const way = Math.abs(end - here) > 60 + list.length * 20 ? dir : -dir;
        const start = here + way * 26;
        const run = a.workers.includes('run');
        lines += `<path d="${rounded([
          [here, line],
          [start, line + 26],
          [start + way * (list.length * 20 - 8), line + 26],
        ])}" stroke="${color}" stroke-width="3.5"${run ? ' stroke-dasharray="1 7"' : ''}/>`;
        list.forEach((state, i) => {
          const fill = state === 'done' ? 'var(--ez-success)' : state === 'failed' ? 'var(--ez-danger)' : 'var(--ez-surface)';
          stops += `<circle cx="${(start + way * (8 + i * 20)).toFixed(1)}" cy="${line + 26}" r="5.5" fill="${fill}" stroke="${state === 'run' ? color : 'var(--ez-surface)'}" stroke-width="2.5"${state === 'run' ? ' class="sc-blink"' : ''}/>`;
        });
      }
      if (a.state !== 'idle') {
        const tone = a.state === 'wait' ? 'var(--ez-warning)' : a.state === 'error' || a.state === 'limit' ? 'var(--ez-danger)' : color;
        const cx = Math.max(32, Math.min(here, w - 32));
        trains += `<g data-move="${encodeURIComponent(a.id)}" data-at="${cx.toFixed(1)} ${line}"><g transform="translate(${cx.toFixed(1)} ${line})">${a.state === 'wait' ? '<rect class="sc-pulse" x="-38" y="-23" width="76" height="46" rx="23" fill="var(--ez-warning)"/>' : ''}<g${a.state === 'run' ? ' class="mt-ride"' : ''}><rect x="-26" y="-12" width="52" height="24" rx="8" fill="${tone}" stroke="var(--ez-surface)" stroke-width="3"/><path d="M-17-4h8v7h-8zM-4-4h8v7h-8zM9-4h8v7h-8z" fill="var(--ez-surface)" opacity=".75"/></g></g></g>`;
      }
      spots.set(a.id, { x: dir < 0 ? 18 : w - 18, y: line - 20 - plateHeight(a), align: dir < 0 ? 'start' : 'end' });
    }
  });
  const lanes = Math.max(1, ...(two ? sides.map((s) => Math.ceil(s.length / 2)) : [actors.length]));
  const right = 42 + Math.max(0, lanes - 2) * LANE;
  const left = two ? right : 42;
  const station = `<g transform="translate(${hub.x} ${hub.y})"><rect x="${-left}" y="-42" width="${left + right}" height="84" rx="42" fill="var(--ez-surface)" stroke="var(--ez-text)" stroke-width="5"/><circle r="28" fill="var(--ez-accent-solid)"/>${micMark(30)}</g>`;
  const water = `<path d="M0 ${height - 120}C${w * 0.2} ${height - 150} ${w * 0.3} ${height - 60} ${w * 0.55} ${height - 70}S${w * 0.85} ${height - 130} ${w} ${height - 90}V${height}H0z" fill="${hue(5)}" opacity=".08"/><path d="M${w * 0.7} 0C${w * 0.7} 90 ${w * 0.8} 100 ${w * 0.88} 70S${w * 0.97} 30 ${w} 40V0z" fill="${hue(1)}" opacity=".08"/>`;
  return {
    height,
    need,
    svg: `<svg width="${w}" height="${height}">${water}<g fill="none" stroke-linecap="round" stroke-linejoin="round">${lines}</g>${stops}${trains}${station}</svg>`,
    spots: actors.map((a) => spots.get(a.id) ?? { x: 0, y: PLATE.h }),
  };
}
