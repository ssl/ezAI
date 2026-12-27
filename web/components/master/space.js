// Space: the master is the sun and every session a planet around it. The arc around a planet is how far it is, its moons are
// its subagents; one that waits for you calls the sun, one that hit its limit is frozen over.
import { chance, hue, micMark, mix, plateHeight, seedOf } from './scene.js';

/** @param {import('./scene.js').Actor} a @param {number} r */
function planet(a, r) {
  const seed = seedOf(a.id);
  const rnd = chance(seed);
  const kind = Math.floor(rnd() * 4);
  const base = a.state === 'idle' ? 'var(--ez-text-faint)' : a.state === 'limit' ? mix(hue(a.color), 30, 'var(--sp-ice)') : hue(a.color);
  const dark = mix(base, 55);
  const light = mix(base, 60, 'white');
  let face = '';
  if (kind === 0)
    for (let i = 0; i < 5; i++)
      face += `<ellipse cx="${(rnd() * 8 - 4).toFixed(1)}" cy="${(-r + (i + 0.6) * r * 0.42).toFixed(1)}" rx="${r * 1.1}" ry="${(r * (0.06 + rnd() * 0.09)).toFixed(1)}" fill="${i % 2 ? dark : light}" opacity=".7"/>`;
  else if (kind === 1)
    for (let i = 0; i < 6; i++)
      face += `<path d="M${(rnd() * 2 - 1.2) * r} ${(rnd() * 2 - 1.2) * r}q${r * 0.5}-${r * 0.3} ${r * 0.7} ${r * 0.1}t-${r * 0.2} ${r * 0.5}t-${r * 0.6}-${r * 0.1}z" fill="${light}" opacity=".75"/>`;
  else
    for (let i = 0; i < 8; i++) {
      const s = r * (0.09 + rnd() * 0.17);
      const [x, y] = [(rnd() * 1.7 - 0.85) * r, (rnd() * 1.7 - 0.85) * r];
      face += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${s.toFixed(1)}" fill="${dark}" opacity=".6"/><path d="M${(x - s).toFixed(1)} ${y.toFixed(1)}a${s.toFixed(1)} ${s.toFixed(1)} 0 0 0 ${(s * 2).toFixed(1)} 0" fill="none" stroke="${light}" stroke-opacity=".6" stroke-width="1.5"/>`;
    }
  if (a.state === 'error')
    face += `<path d="M${-r} ${-r * 0.3}l${r * 0.5} ${r * 0.3} ${r * 0.2}-${r * 0.4} ${r * 0.5} ${r * 0.7} ${r * 0.8}-${r * 0.3}M${-r * 0.3} ${r}l${r * 0.2}-${r * 0.7} ${r * 0.4}-${r * 0.1}" fill="none" stroke="var(--sp-lava)" stroke-width="4" stroke-linejoin="round"/>`;
  if (a.state === 'limit')
    face += `<path d="M${-r} ${-r * 0.4}q${r}-${r * 0.5} ${2 * r} 0V${-r}H${-r}zM${-r} ${r * 0.6}q${r} ${r * 0.3} ${2 * r} 0V${r}H${-r}z" fill="var(--sp-white)" opacity=".75"/>`;
  const ring = kind === 3 && a.state !== 'idle';
  const half = (/** @type {number} */ s) =>
    `<path d="M${-r * 1.75} 0A${r * 1.75} ${r * 0.5} 0 0 ${s} ${r * 1.75} 0" fill="none" stroke="${light}" stroke-width="${r * 0.2}" opacity=".75" transform="rotate(-16)"/>`;
  const id = `sp-p${seed}`;
  return `${ring ? half(1) : ''}<clipPath id="${id}"><circle r="${r}"/></clipPath><circle r="${r}" fill="${base}"/><g clip-path="url(#${id})">${face}<circle r="${r + 1}" fill="url(#sp-shade)"/></g>${ring ? half(0) : ''}`;
}

/** @param {number} r @param {number} share */
function arc(r, share) {
  if (share >= 1) return `<circle r="${r}"/>`;
  const at = share * Math.PI * 2;
  return `<path d="M0 ${-r}A${r} ${r} 0 ${share > 0.5 ? 1 : 0} 1 ${(Math.sin(at) * r).toFixed(1)} ${(-Math.cos(at) * r).toFixed(1)}"/>`;
}

/** @type {import('./scene.js').Scene['draw']} */
export function draw(actors, w, h) {
  const wide = w >= 720;
  /** Planets per orbit, from the sun out. @type {number[]} */
  const orbits = [];
  for (let left = actors.length, room = 4; left > 0; left -= room, room += 4) orbits.push(Math.min(left, room));
  const need = wide ? Math.max(480, orbits.length * 2 * 158 + 200) : 210 + actors.length * 158;
  const height = Math.max(h, need);
  const sun = { x: w / 2, y: wide ? height / 2 - 24 : 82 };
  const rnd = chance(23);
  let sky = '';
  for (let i = 0; i < 190; i++)
    sky += `<circle cx="${(rnd() * w).toFixed()}" cy="${(rnd() * height).toFixed()}" r="${(0.4 + rnd() ** 4 * 1.8).toFixed(1)}" opacity="${(0.25 + rnd() * 0.65).toFixed(2)}"/>`;
  let back = `<defs><radialGradient id="sp-sun"><stop offset="0" stop-color="var(--sp-white)"/><stop offset=".45" stop-color="var(--sp-sun)"/><stop offset="1" stop-color="var(--ez-accent-solid)"/></radialGradient><radialGradient id="sp-shade" cx=".34" cy=".3" r=".78"><stop offset="0" stop-color="var(--sp-white)" stop-opacity=".28"/><stop offset=".4" stop-color="var(--sp-deep)" stop-opacity="0"/><stop offset="1" stop-color="var(--sp-deep)" stop-opacity=".78"/></radialGradient><radialGradient id="sp-glow"><stop offset="0" stop-color="var(--sp-sun)" stop-opacity=".55"/><stop offset=".4" stop-color="var(--ez-accent-solid)" stop-opacity=".2"/><stop offset="1" stop-color="var(--ez-accent-solid)" stop-opacity="0"/></radialGradient>${[5, 2, 8].map((n, i) => `<radialGradient id="sp-n${i}"><stop offset="0" stop-color="${hue(n)}" stop-opacity=".26"/><stop offset="1" stop-color="${hue(n)}" stop-opacity="0"/></radialGradient>`).join('')}</defs><rect width="${w}" height="${height}" fill="var(--sp-deep)"/>`;
  back += `<ellipse cx="${w * 0.2}" cy="${height * 0.24}" rx="${w * 0.36}" ry="${height * 0.34}" fill="url(#sp-n0)"/><ellipse cx="${w * 0.82}" cy="${height * 0.7}" rx="${w * 0.4}" ry="${height * 0.42}" fill="url(#sp-n1)"/><ellipse cx="${w * 0.6}" cy="${height * 0.1}" rx="${w * 0.3}" ry="${height * 0.24}" fill="url(#sp-n2)"/><g fill="var(--sp-white)">${sky}</g>`;
  back += `<g transform="translate(${w * 0.9} ${height * 0.12}) rotate(24)" class="sc-blink"><path d="M0 0h-120" stroke="var(--sp-white)" stroke-width="2" stroke-linecap="round" opacity=".5"/><circle r="3" fill="var(--sp-white)"/></g>`;

  let rings = '';
  let calls = '';
  let cast = '';
  /** @type {import('./scene.js').Spot[]} */
  const spots = [];
  const count = orbits.length;
  let i = 0;
  orbits.forEach((many, k) => {
    const ry = wide ? Math.min(((k + 1) * (height / 2 - 90)) / count, (k + 1) * 250) : 0;
    const rx = Math.min((w / 2 - 128) * (count === 1 ? 0.72 : 0.64 + (0.36 * k) / (count - 1)), ry * 2.6);
    if (wide) rings += `<ellipse cx="${sun.x}" cy="${sun.y}" rx="${rx}" ry="${ry}"/>`;
    for (let j = 0; j < many; j++, i++) {
      const a = actors[i];
      if (!a) continue;
      const turn = Math.PI * (0.75 + (k % 2 ? 0.25 : 0)) + ((j % 2 ? -1 : 1) * Math.ceil(j / 2) * Math.PI * 2) / many;
      const x = wide ? sun.x + Math.cos(turn) * rx : w / 2 + (i % 2 ? 1 : -1) * Math.min(70, w * 0.18);
      const y = wide ? sun.y - Math.sin(turn) * ry : 222 + i * 158;
      const r = a.state === 'idle' ? 17 : 31;
      const live = a.state === 'run' || a.state === 'wait';
      const tone =
        a.state === 'wait'
          ? 'var(--ez-warning)'
          : a.state === 'done'
            ? 'var(--ez-success)'
            : a.state === 'error'
              ? 'var(--ez-danger)'
              : hue(a.color);
      if (live)
        calls += `<path d="M${sun.x} ${sun.y}L${x.toFixed(1)} ${y.toFixed(1)}" stroke="${tone}" stroke-width="${a.state === 'wait' ? 2.5 : 1.5}" stroke-dasharray="${a.state === 'wait' ? '4 9' : '1 11'}" opacity="${a.state === 'wait' ? 0.9 : 0.55}"/>`;
      let body = a.state === 'wait' ? `<circle class="sc-pulse" r="${r + 24}" fill="var(--ez-warning)"/>` : '';
      if (a.state !== 'idle')
        body += `<g fill="none" stroke-width="3.5" stroke-linecap="round"><circle r="${r + 11}" stroke="var(--sp-white)" stroke-opacity=".16"/><g stroke="${tone}">${arc(r + 11, a.share)}</g></g>`;
      body += planet(a, r);
      const moons = a.workers.slice(0, 6);
      moons.forEach((state, m) => {
        const at = (m / moons.length) * Math.PI * 2 + 0.6;
        const fill = state === 'done' ? 'var(--ez-success)' : state === 'failed' ? 'var(--ez-danger)' : 'var(--sp-moon)';
        const [mx, my] = [Math.cos(at) * (r + 24), Math.sin(at) * (r + 24) * 0.82];
        body += `<g${state === 'run' ? ' class="sc-hop"' : ''}><circle cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="6" fill="${fill}"/><circle cx="${(mx + 1.5).toFixed(1)}" cy="${(my + 1.5).toFixed(1)}" r="1.7" fill="var(--sp-deep)" opacity=".45"/></g>`;
      });
      if (a.state === 'error')
        body += `<g class="sc-smoke" fill="var(--ez-danger)">${[
          [-r - 12, -20, 4],
          [-r - 22, -34, 3],
          [r + 14, -30, 4],
          [r + 26, -18, 2.5],
        ]
          .map(([dx, dy, s]) => `<path d="M${dx} ${dy}l${s}-${s} ${s} ${s}-${s} ${s}z"/>`)
          .join('')}</g>`;
      if (a.state === 'run')
        body += `<g transform="rotate(${(a.share * 360).toFixed()})"><g transform="translate(0 ${-r - 11}) rotate(90)"><path class="sc-blink" d="M-7-3l-11 3 11 3z" fill="var(--sp-sun)"/><path d="M-8-5q12-3 18 5-6 8-18 5z" fill="var(--sp-white)"/></g></g>`;
      if (a.state === 'done')
        body += `<g transform="translate(${r * 0.72} ${-r * 0.72})"><path d="M0 4V-26" stroke="var(--sp-white)" stroke-width="2.5"/><path class="sc-wave" d="M0-26h20l-6 6 6 6H0z" fill="var(--ez-success)"/></g>`;
      cast += `<g data-move="${encodeURIComponent(a.id)}" data-at="${x.toFixed(1)} ${y.toFixed(1)}"><g transform="translate(${x.toFixed(1)} ${y.toFixed(1)})">${body}</g></g>`;
      spots.push({
        x: Math.max(112, Math.min(x, w - 112)),
        y: Math.min(y + r + (a.state === 'idle' ? 8 : 22), height - plateHeight(a) - 8),
      });
    }
  });
  const flares = Array.from(
    { length: 12 },
    (_, n) => `<path d="M0-52l5-14 5 14z" transform="rotate(${n * 30}) translate(-5 0)" fill="var(--sp-sun)" opacity=".8"/>`,
  ).join('');
  const star = `<g transform="translate(${sun.x} ${sun.y})"><circle r="150" fill="url(#sp-glow)"/><g class="mt-climb">${flares}</g><circle r="46" fill="url(#sp-sun)"/><circle r="27" fill="var(--ez-accent-solid)"/>${micMark(30)}</g>`;
  return {
    height,
    need,
    svg: `<svg width="${w}" height="${height}">${back}<g fill="none" stroke="var(--sp-white)" stroke-opacity=".17" stroke-dasharray="2 7" stroke-linecap="round">${rings}</g><g fill="none" stroke-linecap="round">${calls}</g>${star}${cast}</svg>`,
    spots,
    loose: true,
  };
}
