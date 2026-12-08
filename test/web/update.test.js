import assert from 'node:assert/strict';
import test from 'node:test';
import { afterUpdate, canApply, statusLine } from '../../web/core/update.js';

/** @type {UpdateStatus} */
const fresh = { state: 'ok', rev: 'a1', behind: 0, commits: [], checkedAt: null, supervised: true, manualRestart: false, applying: false };

test('afterUpdate: a desktop app whose code changed starts again, changed web files reload the page, anything else does nothing', () => {
  assert.equal(afterUpdate({ web: true, desktop: true }, true), 'relaunch');
  assert.equal(afterUpdate({ web: false, desktop: true }, true), 'relaunch');
  assert.equal(afterUpdate({ web: true, desktop: false }, true), 'reload');
  // a browser, or a desktop app too old to start itself again
  assert.equal(afterUpdate({ web: true, desktop: true }, false), 'reload');
  assert.equal(afterUpdate({ web: false, desktop: true }, false), 'none');
  assert.equal(afterUpdate({ web: false, desktop: false }, true), 'none');
});

test('statusLine: a running step first, then why ezAI cannot update, then what waits', () => {
  assert.deepEqual(statusLine(fresh, null), { key: 'update.unchecked' });
  const checked = { ...fresh, checkedAt: '2026-01-01T00:00:00Z' };
  assert.deepEqual(statusLine(checked, null), { key: 'update.upToDate' });
  assert.deepEqual(statusLine({ ...checked, behind: 1 }, null), { key: 'update.behindOne', vars: { count: 1 } });
  assert.deepEqual(statusLine({ ...checked, behind: 3 }, null), { key: 'update.behind', vars: { count: 3 } });
  assert.deepEqual(statusLine({ ...checked, state: 'dirty', behind: 3 }, null), { key: 'update.state.dirty' });
  assert.deepEqual(statusLine({ ...checked, state: 'not_git', rev: null }, null), { key: 'update.state.not_git' });
  assert.deepEqual(statusLine({ ...checked, manualRestart: true }, null), { key: 'update.manualRestart' });
  assert.deepEqual(statusLine({ ...checked, applying: true }, null), { key: 'update.busy' });
  assert.deepEqual(statusLine({ ...checked, behind: 3 }, 'preflight'), { key: 'update.phase.preflight' });
});

test('canApply: only a clean checkout that is behind, with no update running or half done', () => {
  assert.equal(canApply(fresh), false);
  assert.equal(canApply({ ...fresh, behind: 2 }), true);
  assert.equal(canApply({ ...fresh, behind: 2, state: 'diverged' }), false);
  assert.equal(canApply({ ...fresh, behind: 2, applying: true }), false);
  assert.equal(canApply({ ...fresh, behind: 2, manualRestart: true }), false);
});
