import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeDom } from './helpers.js';

fakeDom();
const { PLATE } = await import('../../web/components/master/scene.js');

/** @type {import('../../web/components/master/lane-state.js').LaneState[]} */
const STATES = ['wait', 'error', 'run', 'limit', 'done', 'idle'];
/** `n` sessions in every state, with and without a task list, some with more steps and workers than a scene draws. @param {number} n */
const cast = (n) =>
  Array.from({ length: n }, (_, i) => {
    const total = [0, 5, 30][i % 3] ?? 0;
    const done = Math.floor(total / 2);
    return {
      id: `s${i}"<`,
      state: STATES[i % STATES.length] ?? 'run',
      color: 5,
      done,
      total,
      share: total ? done / total : 0.5,
      workers: /** @type {Array<'run' | 'done' | 'failed'>} */ (Array.from({ length: i % 17 }, (_, k) => ['run', 'done', 'failed'][k % 3])),
    };
  });

for (const name of ['metro', 'office', 'base', 'mountain', 'space', 'garden', 'radar'])
  test(`${name}: any number of sessions at any width has a place for each, on the scene`, async () => {
    /** @type {import('../../web/components/master/scene.js').Scene} */
    const scene = await import(`../../web/components/master/${name}.js`);
    for (const n of [0, 1, 2, 7, 24])
      for (const w of [320, 374, 760, 1020, 1400]) {
        const actors = cast(n);
        const { height, svg, spots } = scene.draw(actors, w, 480);
        const at = `${n} sessions, ${w} wide`;
        assert.ok(height >= 480, at);
        assert.equal(spots.length, n, at);
        assert.doesNotMatch(svg, /NaN|undefined|Infinity/, at);
        assert.ok(!svg.includes('"<'), 'an id cannot break out of its attribute');
        for (const { x, y } of spots) {
          assert.ok(x >= 0 && x <= w, `${at}: ${x}`);
          assert.ok(y >= 0 && y + PLATE.h <= height, `${at}: ${y} of ${height}`);
        }
      }
  });
