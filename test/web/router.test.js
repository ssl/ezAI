import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { fakeDom, fresh, setGlobal } from './helpers.js';

/** A router of its own per test: the routes live at module level. */
/** @type {typeof import('../../web/core/ui.js')} */
let ui;
/** @type {HTMLElement} */
let outlet;
beforeEach(async () => {
  outlet = fakeDom().el('div');
  ui = await fresh('../../web/core/ui.js');
});

/** The history of the tab: its entries and the one on screen. */
/** @type {{ entries: { hash: string, state: unknown }[], at: number }} */
let tab;
beforeEach(() => {
  tab = { entries: [{ hash: location.hash, state: null }], at: 0 };
  const here = () => /** @type {{ hash: string, state: unknown }} */ (tab.entries[tab.at]);
  setGlobal('history', {
    get state() {
      return here().state;
    },
    /** @param {unknown} state */
    replaceState(state) {
      here().state = state;
      here().hash = location.hash;
    },
    /** @param {number} steps */
    go(steps) {
      tab.at += steps;
      location.hash = here().hash;
      window.dispatchEvent(new Event('hashchange'));
    },
  });
});

/**
 * What the browser does on a navigation: a new entry after the one on screen, and what came after that is gone.
 * @param {string} path
 */
function go(path) {
  location.hash = `#${path}`;
  tab.entries.splice(tab.at + 1, tab.entries.length, { hash: location.hash, state: null });
  tab.at++;
  window.dispatchEvent(new Event('hashchange'));
}

test('the router renders the route of the hash, with its decoded parameters, and announces it', () => {
  /** @type {unknown[]} */
  const seen = [];
  /** @type {unknown[]} */
  const announced = [];
  ui.route('/', () => void seen.push('home'));
  ui.route('/s/:id', (params, into) => void seen.push([params, into === outlet]));
  window.addEventListener('ez:route', (e) => {
    assert.ok(e instanceof CustomEvent);
    announced.push(e.detail.path);
  });
  location.hash = '#/';
  ui.startRouter(outlet);
  go('/s/a%20b?tab=1');
  go('/nowhere');
  assert.deepEqual(seen, ['home', [{ id: 'a b' }, true]]);
  assert.deepEqual(announced, ['/', '/s/a%20b', '/nowhere']);
});

test('a parameter that is not valid percent-encoding reaches the view as written', () => {
  /** @type {string[]} */
  const seen = [];
  ui.route('/s/:id', (params) => void seen.push(params.id));
  location.hash = '#/s/50%';
  ui.startRouter(outlet);
  assert.deepEqual(seen, ['50%']);
});

test('leaving a route runs the cleanup of its view and empties the outlet', () => {
  /** @type {string[]} */
  const log = [];
  ui.route('/a', (_params, into) => {
    into.append('a');
    return () => log.push('a gone');
  });
  ui.route('/b', () => void log.push(`b sees "${outlet.textContent}"`));
  location.hash = '#/a';
  ui.startRouter(outlet);
  assert.equal(outlet.textContent, 'a');
  go('/b');
  go('/b');
  assert.deepEqual(log, ['a gone', 'b sees ""', 'b sees ""']);
});

test('a router that is stopped and started again mounts a view once per navigation', () => {
  let mounts = 0;
  let cleanups = 0;
  ui.route('/s/:id', () => {
    mounts += 1;
    return () => {
      cleanups += 1;
    };
  });
  location.hash = '#/s/1';
  // the shell is redrawn after every saved setting, and the router moves to the new outlet each time
  let stop = ui.startRouter(outlet);
  for (let i = 0; i < 3; i++) {
    stop();
    stop = ui.startRouter(outlet);
  }
  assert.equal(mounts, 4);
  assert.equal(cleanups, 3, 'stopping cleans up the view on screen');
  go('/s/2');
  assert.equal(mounts, 5, 'one navigation, one mount');
  assert.equal(cleanups, 4);
  stop();
  go('/s/3');
  assert.equal(mounts, 5, 'a stopped router no longer follows the hash');
});

test('a view that guards its exit is asked before the app goes elsewhere; a no puts the address back', async () => {
  /** @type {string[]} */
  const log = [];
  /** What the user answers; null: there is nothing unsaved, so nobody is asked. @type {boolean | null} */
  let answer = false;
  ui.route('/a', () => {
    const off = ui.guardLeave(() => (answer === null ? true : Promise.resolve(answer)));
    return () => {
      off();
      log.push('a gone');
    };
  });
  ui.route('/b', () => void log.push('b'));
  go('/a');
  ui.startRouter(outlet);

  go('/b');
  assert.equal(location.hash, '#/a', 'the address is back at the view on screen while the user decides');
  await Promise.resolve();
  assert.deepEqual(log, [], 'no: the view stays');

  answer = true;
  go('/b');
  assert.equal(location.hash, '#/a');
  await Promise.resolve();
  assert.equal(location.hash, '#/b', 'yes: the app goes where it was going');
  assert.deepEqual(log, ['a gone', 'b']);

  go('/a');
  answer = null;
  go('/b');
  assert.deepEqual(log, ['a gone', 'b', 'a gone', 'b']);
});

test('a no to leaving keeps the history of the tab: Back still leads to the page before', async () => {
  /** @type {string[]} */
  const log = [];
  let answer = false;
  ui.route('/list', () => void log.push('list'));
  ui.route('/other', () => void log.push('other'));
  ui.route('/edit', () => {
    log.push('edit');
    return ui.guardLeave(() => Promise.resolve(answer));
  });
  go('/list');
  ui.startRouter(outlet);
  go('/other');
  go('/edit');
  const hashes = () => tab.entries.map((e) => e.hash);
  assert.deepEqual(hashes(), ['', '#/list', '#/other', '#/edit']);

  history.go(-1);
  assert.equal(location.hash, '#/edit', 'the address is back at the view on screen');
  await Promise.resolve();
  assert.deepEqual(hashes(), ['', '#/list', '#/other', '#/edit'], 'no entry was rewritten');
  assert.deepEqual(log, ['list', 'other', 'edit']);

  // two steps back at once, as from the history menu of the browser
  answer = true;
  history.go(-2);
  assert.equal(location.hash, '#/edit');
  await Promise.resolve();
  assert.equal(location.hash, '#/list', 'yes: the app goes the two steps it was asked to');
  assert.deepEqual(log, ['list', 'other', 'edit', 'list']);
  assert.deepEqual(hashes(), ['', '#/list', '#/other', '#/edit'], 'Forward still leads to the pages after');
});

test('a sheet guard stacks on the view guard: both are asked, and closing the sheet leaves the view guard in place', async () => {
  /** @type {string[]} */
  const asked = [];
  const answers = { sheet: true, view: false };
  /** @type {() => void} */
  let closeSheet = () => {};
  ui.route('/a', () => {
    const off = ui.guardLeave(() => {
      asked.push('view');
      return Promise.resolve(answers.view);
    });
    closeSheet = ui.guardLeave(() => {
      asked.push('sheet');
      return Promise.resolve(answers.sheet);
    });
    return off;
  });
  ui.route('/b', () => {});
  go('/a');
  ui.startRouter(outlet);

  go('/b');
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(asked, ['sheet', 'view'], 'the sheet first, then the view under it');
  assert.equal(location.hash, '#/a', 'the view said no');

  asked.length = 0;
  answers.sheet = false;
  go('/b');
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(asked, ['sheet'], 'a no from the sheet ends it');

  asked.length = 0;
  closeSheet();
  go('/b');
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(asked, ['view'], 'the view still guards once the sheet is gone');
  assert.equal(location.hash, '#/a');

  answers.view = true;
  go('/b');
  await new Promise((r) => setTimeout(r));
  assert.equal(location.hash, '#/b');
});
