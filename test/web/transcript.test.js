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
    canUndo: () => false,
    onRewind: () => {},
    onUndoNote: () => {},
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
    canUndo: () => false,
    onRewind: () => {},
    onUndoNote: () => {},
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

/**
 * @param {string} id
 * @param {MessagePart[]} parts
 */
const assistant = (id, parts) => message({ id, role: 'assistant', parts });

test('an older page is drawn into rows of its own, in order, without touching the list or what is already shown', () => {
  /** @type {[unknown, boolean][]} */
  const inputs = [];
  /** @type {HTMLElement[]} */
  const rows = [];
  const view = createTranscript({
    append: (node) => {
      rows.push(node);
      return node;
    },
    scroll: () => {},
    canRewind: () => false,
    canUndo: () => false,
    onRewind: () => {},
    onUndoNote: () => {},
    onToolInput: (input, older) => inputs.push([input, older]),
    onAnswer: async () => {},
  });
  view.history(user('m3', 'newest'));
  view.history(assistant('m4', [{ type: 'tool_use', toolUseId: 't2', name: 'Read', input: { file_path: '/new/a.ts' } }]));
  const older = view.older([
    user('m1', 'oldest'),
    assistant('m2', [{ type: 'tool_use', toolUseId: 't1', name: 'Read', input: { file_path: '/old/b.ts' } }]),
    user('m3', 'newest'),
  ]);
  assert.deepEqual(
    older.map((row) => row.dataset.id ?? row.dataset.part),
    ['m1', 'tool-call'],
  );
  assert.equal(rows.length, 2, 'the rows are the caller’s to place');
  assert.deepEqual(inputs, [
    [{ file_path: '/new/a.ts' }, false],
    [{ file_path: '/old/b.ts' }, true],
  ]);
  // what is drawn next goes to the end of the list again
  view.message(user('m5', 'later'));
  assert.equal(rows.at(-1)?.dataset.id, 'm5');
});

test('a tool result shown before its call was loaded fills the card when the older page brings the call', () => {
  const { view } = transcript();
  view.history(assistant('m2', [{ type: 'tool_result', toolUseId: 't1', content: 'hi' }]));
  const [card] = view.older([assistant('m1', [{ type: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'echo hi' } }])]);
  assert.equal(card?.dataset.state, 'done');
});

test('subagent steps on the newest page wait for their Task card from an older page, then fill it', () => {
  const { rows, view } = transcript();
  view.history(
    assistant('m2', [
      { type: 'tool_use', toolUseId: 's1', name: 'Read', input: { file_path: '/a.ts' }, parentToolUseId: 'task1' },
      { type: 'text', text: 'found it', parentToolUseId: 'task1' },
    ]),
  );
  view.history(user('m3', 'next'));
  assert.deepEqual(
    rows.map((row) => row.dataset.id),
    ['m3'],
    'no step shows as a row of its own',
  );
  const [card] = view.older([assistant('m1', [{ type: 'tool_use', toolUseId: 'task1', name: 'Task', input: { prompt: 'look' } }])]);
  assert.ok(card);
  assert.equal(fake(card).parts('tool-call').length, 2, 'the step is a card inside the Task card');
  assert.equal(fake(card).parts('subagent-text')[0]?.textContent, 'found it');
  assert.deepEqual(view.unpark(), []);
});

test('steps whose Task card never comes show as rows once no older page is left', () => {
  const { view } = transcript();
  view.history(assistant('m2', [{ type: 'text', text: 'lost step', parentToolUseId: 'gone' }]));
  const rows = view.unpark();
  assert.deepEqual(
    rows.map((row) => row.textContent),
    ['lost step'],
  );
  assert.deepEqual(view.unpark(), []);
});

test('the note of a model switch gets an undo button for its turn; other notes and engines that cannot do not', () => {
  /** @type {string[]} */
  const undone = [];
  /** @param {boolean} can */
  const view = (can) => {
    /** @type {HTMLElement[]} */
    const rows = [];
    const v = createTranscript({
      append: (node) => {
        rows.push(node);
        return node;
      },
      scroll: () => {},
      canRewind: () => false,
      canUndo: () => can,
      onRewind: () => {},
      onUndoNote: (id) => undone.push(id),
      onToolInput: () => {},
      onAnswer: async () => {},
    });
    return { rows, v };
  };
  const note = message({ id: 'n1', role: 'system', parts: [textPart('⚠ Opus 5.5 → Opus 4.8')], switch: { from: 'a', to: 'b' } });
  const plain = message({ id: 'n2', role: 'system', parts: [textPart('⚠ restarted')] });
  const { rows, v } = view(true);
  v.message(note);
  v.message(plain);
  /** @param {HTMLElement | undefined} row */
  const undoOf = (row) => fake(row).parts('note-undo')[0];
  assert.equal(undoOf(rows[1]), undefined);
  const button = undoOf(rows[0]);
  assert.equal(button?.textContent, 'Undo message');
  for (const fn of button?.listeners.click ?? []) fn({});
  assert.deepEqual(undone, ['n1']);
  const off = view(false);
  off.v.message(note);
  assert.equal(undoOf(off.rows[0]), undefined);
});
