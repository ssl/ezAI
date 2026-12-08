import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { fake, fakeDom, loadTranslations, message, textPart } from './helpers.js';

fakeDom();
const { createTranscript } = await import('../../web/components/session/transcript.js');
before(() => loadTranslations('en'));

/** A transcript whose rows land in `rows`. */
function transcript() {
  /** @type {HTMLElement[]} */
  const rows = [];
  const view = createTranscript({
    append: (node) => {
      rows.push(node);
      return node;
    },
    scroll: () => {},
    canRewind: () => false,
    onRewind: () => {},
    onToolInput: () => {},
    onAnswer: async () => {},
  });
  return { rows, view };
}
/**
 * @param {string} id
 * @param {string} text
 */
const user = (id, text) => message({ id, role: 'user', parts: [textPart(text)] });
/**
 * A message whose only part is no part at all, parsed from JSON as it would arrive from the daemon.
 * @param {string} id
 * @returns {SessionMessage}
 */
const unrenderable = (id) => JSON.parse(JSON.stringify({ ...message({ id, role: 'assistant' }), parts: [null] }));

test('a stored message that cannot be rendered becomes an error line; the messages around it still appear', (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const { rows, view } = transcript();
  const history = [user('m1', 'first'), unrenderable('m2'), user('m3', 'last')];
  for (const message of history) view.history(message);
  assert.deepEqual(
    rows.map((row) => [row.dataset.role, row.textContent]),
    [
      ['user', 'first'],
      ['system', 'This message could not be shown.'],
      ['user', 'last'],
    ],
  );
  const [note] = fake(rows[1]).parts('session-note');
  assert.equal(note.dataset.tone, 'error');
  assert.equal(note.attributes.role, 'alert');
  assert.equal(logged.mock.callCount(), 1, 'the cause goes to the console');
});

test('a live message that cannot be rendered becomes an error line as well', (t) => {
  t.mock.method(console, 'error', () => {});
  const { rows, view } = transcript();
  view.message(unrenderable('m1'));
  view.message(user('m2', 'next'));
  assert.deepEqual(
    rows.map((row) => row.textContent),
    ['This message could not be shown.', 'next'],
  );
});

test('an approval whose input cannot be drawn still gets a card that can be answered', (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  /** @type {string[]} */
  const answers = [];
  /** @type {HTMLElement[]} */
  const rows = [];
  const view = createTranscript({
    append: (node) => {
      rows.push(node);
      return node;
    },
    scroll: () => {},
    canRewind: () => false,
    onRewind: () => {},
    onToolInput: () => {},
    onAnswer: async (aid, kind) => {
      answers.push(`${aid}:${kind}`);
    },
  });
  // a getter that throws stands in for any input the card cannot read
  const input = Object.defineProperty({}, 'command', {
    enumerable: true,
    get() {
      throw new Error('unreadable');
    },
  });
  view.approval({ aid: 'a1', tool: 'Bash', input, remember: null });
  assert.equal(rows.length, 1);
  assert.equal(logged.mock.callCount(), 1);
  const allow = fake(rows[0])
    .all()
    .find((el) => el.dataset.action === 'allow');
  assert.ok(allow, 'the card has its buttons');
});

test('own messages still waiting for the daemon survive a redraw of the history', () => {
  const { rows, view } = transcript();
  view.history(user('m1', 'earlier'));
  view.addPending('on its way');
  view.addPending('also waiting');

  // the connection came back: the history is drawn again, and it holds one of the two by now
  rows.length = 0;
  view.reset();
  view.history(user('m1', 'earlier'));
  view.history(user('m2', 'on its way'));
  view.showPending();
  assert.deepEqual(
    rows.map((row) => [row.textContent, row.dataset.pending ?? 'false']),
    [
      ['earlier', 'false'],
      ['on its way', 'false'],
      ['also waiting', 'true'],
    ],
  );

  // the confirmation that follows marks the bubble instead of adding one
  view.message(user('m3', 'also waiting'));
  assert.equal(rows.length, 3);
  assert.equal(rows[2]?.dataset.pending, 'false');
});

test('an earlier message with the same text is not taken for the one that waits', () => {
  const { rows, view } = transcript();
  view.history(user('m1', 'again'));
  view.addPending('again');
  rows.length = 0;
  view.reset();
  view.history(user('m1', 'again'));
  view.showPending();
  assert.deepEqual(
    rows.map((row) => row.dataset.pending ?? 'false'),
    ['false', 'true'],
  );
});
