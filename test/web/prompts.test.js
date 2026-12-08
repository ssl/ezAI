import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { fake, fakeClient, fakeDom, loadTranslations, profile, session } from './helpers.js';

const { el } = fakeDom();
const { expandPrompt, promptsFor, withPrompts } = await import('../../web/core/prompts.js');
const { createSessionData } = await import('../../web/components/session/session-data.js');
const { createSender } = await import('../../web/components/session/sender.js');
const { createSendQueue } = await import('../../web/components/session/send-queue.js');
const { attachInputExtras } = await import('../../web/components/session/input-extras.js');
before(() => loadTranslations('en'));

/**
 * @param {string} name
 * @param {string} text
 * @param {Partial<SavedPrompt>} [o]
 * @returns {SavedPrompt}
 */
const saved = (name, text, o = {}) => ({
  id: name,
  name,
  description: '',
  text,
  scope: 'all',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...o,
});

test('expandPrompt: $ARGUMENTS takes what follows the name, everywhere it is; without it the arguments follow the text', () => {
  const list = [saved('review', 'Review $ARGUMENTS. Then $ARGUMENTS again.'), saved('plain', 'Say hi.\n')];
  assert.equal(expandPrompt('/review src/app.js', list), 'Review src/app.js. Then src/app.js again.');
  assert.equal(expandPrompt('/review', list), 'Review . Then  again.');
  assert.equal(expandPrompt('  /review  a\nb  ', list), 'Review a\nb. Then a\nb again.');
  assert.equal(expandPrompt('/plain', list), 'Say hi.\n');
  assert.equal(expandPrompt('/plain and more', list), 'Say hi.\n\nand more');
  // replacement patterns in what is typed stay as typed
  assert.equal(expandPrompt("/review $& $' $1", list), "Review $& $' $1. Then $& $' $1 again.");
  assert.equal(expandPrompt('/unknown x', list), null);
  assert.equal(expandPrompt('/reviewer', list), null);
  assert.equal(expandPrompt('review x', list), null);
  assert.equal(expandPrompt('/', list), null);
});

test('promptsFor: prompts for every account or naming this one; all of them while the account is unknown', () => {
  const list = [saved('a', 'x'), saved('b', 'x', { scope: ['p1'] }), saved('c', 'x', { scope: ['p2'] }), saved('d', 'x', { scope: [] })];
  assert.deepEqual(
    promptsFor(list, 'p1').map((p) => p.name),
    ['a', 'b'],
  );
  assert.deepEqual(
    promptsFor(list, null).map((p) => p.name),
    ['a', 'b', 'c', 'd'],
  );
  assert.deepEqual(promptsFor(null, 'p1'), []);
});

test('withPrompts: a prompt takes the place of a command of its name and says so; sorted; the first line stands in for a description', () => {
  const commands = [
    { name: 'review', description: 'Claude Code review' },
    { name: 'compact', description: 'Compact' },
  ];
  assert.equal(withPrompts(commands, []), commands);
  assert.deepEqual(withPrompts(commands, [saved('review', 'Mine', { description: 'My review' }), saved('zed', '\n  First line\nsecond')]), [
    { name: 'compact', description: 'Compact' },
    { name: 'review', description: 'My review', prompt: true, shadows: true },
    { name: 'zed', description: 'First line', prompt: true, shadows: false },
  ]);
});

test('the "/" list shows a saved prompt with its badge, and one that hides a command says so', () => {
  const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  const suggest = el('div');
  // the fake DOM has no selectors; the list scrolls its chosen row into view with one
  Object.assign(suggest, { querySelector: () => null });
  attachInputExtras({
    ta,
    box: el('div'),
    thumbs: el('div'),
    suggest,
    getCommands: () => [
      { name: 'review', description: 'Mine', prompt: true, shadows: true },
      { name: 'reviewed', description: 'Mine too', prompt: true },
      { name: 'rename', description: 'Rename' },
    ],
  });
  ta.value = '/re';
  ta.selectionStart = ta.selectionEnd = 3;
  for (const fn of fake(ta).listeners.input ?? []) fn({});
  const badges = fake(suggest).parts('suggest-prompt');
  assert.deepEqual(
    badges.map((b) => b.textContent),
    ['Prompt, instead of the command', 'Prompt'],
  );
});

test('a session sends a saved prompt as its text, for the prompts of its account only; a refused one comes back as typed', async () => {
  /** @type {SavedPrompt[]} */
  const prompts = [saved('fix', 'Fix $ARGUMENTS now.'), saved('theirs', 'Not mine.', { scope: ['other'] })];
  const data = createSessionData(
    () => [profile()],
    () => prompts,
  );
  data.setSession(session());
  assert.ok(data.commands().some((c) => c.name === 'fix' && c.prompt));
  assert.ok(!data.commands().some((c) => c.name === 'theirs'));
  /** @type {string[]} */
  const sent = [];
  /** @type {string[]} */
  const builtins = [];
  let refuse = false;
  const queue = createSendQueue();
  const sender = createSender({
    client: fakeClient({
      reply: (op, params) => {
        if (op === 'sessions.send' && 'prompt' in params) sent.push(String(params.prompt));
        if (refuse) throw Object.assign(new Error('busy'), { code: 'conflict' });
        return {};
      },
    }),
    id: 's1',
    data,
    transcript: { addPending: () => ({ el: document.createElement('div'), text: '' }), dropPending() {} },
    queue,
    toBottom() {},
    returnText() {},
    runBuiltin: (text) => {
      builtins.push(text);
      return false;
    },
    apply: (next) => data.setSession(next),
    fail() {},
    isDisposed: () => false,
  });
  assert.equal(await sender.send('/fix the login bug'), true);
  assert.equal(await sender.send('/theirs'), true);
  assert.deepEqual(sent, ['Fix the login bug now.', '/theirs']);
  assert.deepEqual(builtins, ['/theirs'], 'a prompt never reaches the app commands');
  // the engine was busy: the queue keeps what was typed, so it is expanded once when it goes out
  data.setSession(session({ status: 'running' }));
  refuse = true;
  await sender.send('/fix twice');
  assert.equal(queue.drainText(), '/fix twice');
});
