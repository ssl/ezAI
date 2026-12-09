import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { fakeDom, loadTranslations, profile, session } from './helpers.js';

fakeDom();
const { NAV } = await import('../../web/core/nav.js');
const { paletteItems } = await import('../../web/components/palette.js');

before(() => loadTranslations('en'));

/** @param {Partial<AppState>} s */
const items = (s) => paletteItems(/** @type {AppState} */ ({ sessions: [], profiles: [], ...s }));

test('the palette offers a new session, then every screen of the sidebar in its order, then the sessions', () => {
  const list = items({
    sessions: [session({ id: 's1', title: 'Plan', profileId: 'p1' })],
    profiles: [profile({ id: 'p1', label: 'Work' })],
  });
  assert.deepEqual(
    list.map((x) => x.path),
    ['/new', ...NAV.flat().map(([, href]) => href), '/s/s1'],
  );
  for (const path of ['/memory', '/skills', '/mcp', '/prompts'])
    assert.ok(
      list.some((x) => x.path === path),
      path,
    );
  assert.ok(
    list.every((x) => x.label && !x.label.startsWith('nav.')),
    'every screen has a translated name',
  );
  assert.equal(list.at(-1)?.hint, 'Work');
});
